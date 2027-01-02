/*
 * blade-init: minimal PID 1 for Firecracker microVMs managed by Blade.
 * Zero external dependencies — compile statically with:
 *   cc -O2 -static -Wall -Wextra -o blade-init blade-init.c
 *
 * Speaks virtio-vsock (no TAP/bridge/iptables required):
 *   - Port 1024: newline-delimited JSON control channel (start, signal, status, stop)
 *   - Port 1025: HTTP/1.1 forwarder prefixed with "PORT <n>\n" -> 127.0.0.1:<n>
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/vm_sockets.h>
#include <netinet/in.h>
#include <net/if.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/reboot.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define CONTROL_PORT 1024
#define HTTP_PORT 1025
#define EGRESS_PORT 1026
#define BUF_SIZE 65536
#define LOG_CAP 65536

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pid_t g_child_pid = -1;
static int g_exit_code = 0;
static int g_running = 0;
static char g_log_buf[LOG_CAP];
static size_t g_log_pos = 0;
static size_t g_log_len = 0;

static void append_log(const char *data, size_t n) {
    pthread_mutex_lock(&g_mu);
    for (size_t i = 0; i < n; i++) {
        g_log_buf[g_log_pos] = data[i];
        g_log_pos = (g_log_pos + 1) % LOG_CAP;
        if (g_log_len < LOG_CAP) g_log_len++;
    }
    pthread_mutex_unlock(&g_mu);
}

static int write_all(int fd, const char *buf, size_t len);

static void write_json_escaped(int fd, const char *s, size_t n) {
    char out[4096];
    size_t o = 0;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        if (o + 8 >= sizeof(out)) {
            if (write_all(fd, out, o) < 0) return;
            o = 0;
        }
        if (c == '"' || c == '\\') {
            out[o++] = '\\';
            out[o++] = (char)c;
        } else if (c == '\n') {
            out[o++] = '\\';
            out[o++] = 'n';
        } else if (c == '\r') {
            out[o++] = '\\';
            out[o++] = 'r';
        } else if (c == '\t') {
            out[o++] = '\\';
            out[o++] = 't';
        } else if (c < 0x20) {
            o += (size_t)snprintf(out + o, sizeof(out) - o, "\\u%04x", c);
        } else {
            out[o++] = (char)c;
        }
    }
    if (o > 0) (void)write_all(fd, out, o);
}

static void *log_reader(void *arg) {
    int rfd = *(int *)arg;
    free(arg);
    char buf[4096];
    for (;;) {
        ssize_t n = read(rfd, buf, sizeof(buf));
        if (n <= 0) break;
        append_log(buf, (size_t)n);
    }
    close(rfd);
    return NULL;
}

static void mount_basics(void) {
    mkdir("/proc", 0555);
    mkdir("/sys", 0555);
    mkdir("/dev", 0755);
    mkdir("/tmp", 01777);
    mkdir("/data", 0755);
    mount("proc", "/proc", "proc", MS_NOSUID | MS_NOEXEC | MS_NODEV, NULL);
    mount("sysfs", "/sys", "sysfs", MS_NOSUID | MS_NOEXEC | MS_NODEV, NULL);
    mount("devtmpfs", "/dev", "devtmpfs", MS_NOSUID, NULL);
    mount("tmpfs", "/tmp", "tmpfs", MS_NOSUID | MS_NODEV, "size=64m");
    /* Optional writable scratch ext4 drive attached as /dev/vdb. */
    if (access("/dev/vdb", F_OK) == 0) {
        mount("/dev/vdb", "/data", "ext4", MS_NOSUID | MS_NODEV, NULL);
    }
}

static int vsock_listen(unsigned int port) {
    int fd = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    struct sockaddr_vm addr;
    memset(&addr, 0, sizeof(addr));
    addr.svm_family = AF_VSOCK;
    addr.svm_cid = VMADDR_CID_ANY;
    addr.svm_port = port;
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        close(fd);
        return -1;
    }
    if (listen(fd, 64) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}

static int write_all(int fd, const char *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        off += (size_t)n;
    }
    return 0;
}

static int extract_json_str(const char *json, const char *key, char *out, size_t cap) {
    char pat[128];
    snprintf(pat, sizeof(pat), "\"%s\":\"", key);
    const char *p = strstr(json, pat);
    if (!p) return -1;
    p += strlen(pat);
    size_t i = 0;
    while (*p && *p != '"' && i + 1 < cap) {
        if (*p == '\\' && p[1]) p++;
        out[i++] = *p++;
    }
    out[i] = '\0';
    return 0;
}

static int extract_json_int(const char *json, const char *key, int fallback) {
    char pat[128];
    snprintf(pat, sizeof(pat), "\"%s\":", key);
    const char *p = strstr(json, pat);
    if (!p) return fallback;
    p += strlen(pat);
    return atoi(p);
}

static int parse_cmd_array(const char *json, const char *key, char **argv, int max_args, char *arena, size_t arena_cap) {
    char pat[128];
    snprintf(pat, sizeof(pat), "\"%s\":[", key);
    const char *p = strstr(json, pat);
    if (!p) return 0;
    p += strlen(pat);
    int argc = 0;
    size_t used = 0;
    while (*p && *p != ']' && argc < max_args - 1) {
        while (*p == ' ' || *p == ',' || *p == '\t') p++;
        if (*p != '"') break;
        p++;
        char *dst = arena + used;
        size_t len = 0;
        while (*p && *p != '"' && used + len + 1 < arena_cap) {
            if (*p == '\\' && p[1]) p++;
            dst[len++] = *p++;
        }
        dst[len] = '\0';
        used += len + 1;
        argv[argc++] = dst;
        if (*p == '"') p++;
    }
    argv[argc] = NULL;
    return argc;
}

static void *reap_child(void *arg) {
    (void)arg;
    pthread_mutex_lock(&g_mu);
    pid_t pid = g_child_pid;
    pthread_mutex_unlock(&g_mu);
    if (pid <= 0) return NULL;
    int status = 0;
    waitpid(pid, &status, 0);
    pthread_mutex_lock(&g_mu);
    g_running = 0;
    g_child_pid = -1;
    g_exit_code = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    pthread_mutex_unlock(&g_mu);
    return NULL;
}

static void handle_control_conn(int cfd) {
    char buf[16384];
    ssize_t n = read(cfd, buf, sizeof(buf) - 1);
    if (n <= 0) {
        close(cfd);
        return;
    }
    buf[n] = '\0';
    char op[64] = {0};
    extract_json_str(buf, "op", op, sizeof(op));
    char reply[256];

    if (strcmp(op, "status") == 0) {
        pthread_mutex_lock(&g_mu);
        snprintf(reply, sizeof(reply), "{\"ok\":true,\"running\":%s,\"exitCode\":%d}\n",
                 g_running ? "true" : "false", g_exit_code);
        pthread_mutex_unlock(&g_mu);
        write_all(cfd, reply, strlen(reply));
    } else if (strcmp(op, "logs") == 0) {
        int tail = extract_json_int(buf, "tail", 16384);
        if (tail < 256) tail = 256;
        if (tail > LOG_CAP) tail = LOG_CAP;
        char snap[LOG_CAP];
        size_t take = 0;
        pthread_mutex_lock(&g_mu);
        take = g_log_len < (size_t)tail ? g_log_len : (size_t)tail;
        size_t start = (g_log_pos + LOG_CAP - take) % LOG_CAP;
        for (size_t i = 0; i < take; i++) {
            snap[i] = g_log_buf[(start + i) % LOG_CAP];
        }
        pthread_mutex_unlock(&g_mu);
        write_all(cfd, "{\"ok\":true,\"logs\":\"", 19);
        write_json_escaped(cfd, snap, take);
        write_all(cfd, "\"}\n", 3);
    } else if (strcmp(op, "signal") == 0) {
        int sig = extract_json_int(buf, "signal", SIGTERM);
        if (sig < 1 || sig > 64) sig = SIGTERM;
        pthread_mutex_lock(&g_mu);
        pid_t pid = g_child_pid;
        pthread_mutex_unlock(&g_mu);
        if (pid > 0) kill(pid, sig);
        snprintf(reply, sizeof(reply), "{\"ok\":true,\"signal\":%d}\n", sig);
        write_all(cfd, reply, strlen(reply));
    } else if (strcmp(op, "stop") == 0) {
        pthread_mutex_lock(&g_mu);
        pid_t pid = g_child_pid;
        pthread_mutex_unlock(&g_mu);
        if (pid > 0) {
            kill(pid, SIGTERM);
            usleep(200000);
            kill(pid, SIGKILL);
        }
        write_all(cfd, "{\"ok\":true,\"stopping\":true}\n", 28);
        close(cfd);
        sync();
        reboot(RB_POWER_OFF);
        _exit(0);
    } else if (strcmp(op, "start") == 0) {
        char *argv[64];
        char arena[8192];
        int argc = parse_cmd_array(buf, "entrypoint", argv, 64, arena, sizeof(arena));
        if (argc == 0) {
            argc = parse_cmd_array(buf, "cmd", argv, 64, arena, sizeof(arena));
        }
        if (argc == 0) {
            write_all(cfd, "{\"ok\":false,\"error\":\"no entrypoint or cmd\"}\n", 44);
            close(cfd);
            return;
        }
        pthread_mutex_lock(&g_mu);
        if (g_running) {
            pthread_mutex_unlock(&g_mu);
            write_all(cfd, "{\"ok\":true,\"running\":true}\n", 27);
            close(cfd);
            return;
        }
        int log_pipe[2] = {-1, -1};
        int have_pipe = pipe2(log_pipe, O_CLOEXEC) == 0;
        pid_t pid = fork();
        if (pid == 0) {
            if (have_pipe) {
                dup2(log_pipe[1], STDOUT_FILENO);
                dup2(log_pipe[1], STDERR_FILENO);
                close(log_pipe[0]);
                close(log_pipe[1]);
            }
            execvp(argv[0], argv);
            _exit(127);
        } else if (pid > 0) {
            if (have_pipe) {
                close(log_pipe[1]);
                int *rfd = malloc(sizeof(int));
                if (rfd) {
                    *rfd = log_pipe[0];
                    pthread_t ltid;
                    if (pthread_create(&ltid, NULL, log_reader, rfd) == 0) pthread_detach(ltid);
                    else { free(rfd); close(log_pipe[0]); }
                } else {
                    close(log_pipe[0]);
                }
            }
            g_child_pid = pid;
            g_running = 1;
            g_exit_code = 0;
            pthread_t tid;
            if (pthread_create(&tid, NULL, reap_child, NULL) == 0) pthread_detach(tid);
            pthread_mutex_unlock(&g_mu);
            snprintf(reply, sizeof(reply), "{\"ok\":true,\"running\":true,\"pid\":%d}\n", pid);
            write_all(cfd, reply, strlen(reply));
        } else {
            if (have_pipe) {
                close(log_pipe[0]);
                close(log_pipe[1]);
            }
            pthread_mutex_unlock(&g_mu);
            write_all(cfd, "{\"ok\":false,\"error\":\"fork failed\"}\n", 35);
        }
    } else if (strcmp(op, "exec") == 0) {
        char *argv[64];
        char arena[8192];
        char cwd[1024];
        cwd[0] = '\0';
        extract_json_str(buf, "cwd", cwd, sizeof(cwd));
        int timeout_ms = extract_json_int(buf, "timeoutMs", 30000);
        if (timeout_ms < 100) timeout_ms = 100;
        if (timeout_ms > 120000) timeout_ms = 120000;
        int stream_mode = (strstr(buf, "\"stream\":true") != NULL || strstr(buf, "\"stream\": true") != NULL);
        int argc = parse_cmd_array(buf, "cmd", argv, 64, arena, sizeof(arena));
        if (argc == 0) {
            write_all(cfd, "{\"ok\":false,\"error\":\"exec requires cmd\"}\n", 41);
            close(cfd);
            return;
        }
        int out_p[2] = {-1, -1}, err_p[2] = {-1, -1};
        if (pipe2(out_p, O_CLOEXEC) != 0 || pipe2(err_p, O_CLOEXEC) != 0) {
            if (out_p[0] >= 0) { close(out_p[0]); close(out_p[1]); }
            if (err_p[0] >= 0) { close(err_p[0]); close(err_p[1]); }
            write_all(cfd, "{\"ok\":false,\"error\":\"pipe failed\"}\n", 35);
            close(cfd);
            return;
        }
        pid_t pid = fork();
        if (pid == 0) {
            dup2(out_p[1], STDOUT_FILENO);
            dup2(err_p[1], STDERR_FILENO);
            close(out_p[0]); close(out_p[1]);
            close(err_p[0]); close(err_p[1]);
            if (cwd[0] && chdir(cwd) != 0) _exit(126);
            execvp(argv[0], argv);
            _exit(127);
        } else if (pid < 0) {
            close(out_p[0]); close(out_p[1]);
            close(err_p[0]); close(err_p[1]);
            write_all(cfd, "{\"ok\":false,\"error\":\"fork failed\"}\n", 35);
            close(cfd);
            return;
        }
        close(out_p[1]);
        close(err_p[1]);
        char *stdout_buf = stream_mode ? NULL : malloc(LOG_CAP);
        char *stderr_buf = stream_mode ? NULL : malloc(LOG_CAP);
        size_t out_len = 0, err_len = 0;
        int out_open = 1, err_open = 1;
        struct timespec now, start;
        clock_gettime(CLOCK_MONOTONIC, &start);
        int status = 0;
        int exited = 0;
        int timed_out = 0;
        while (out_open || err_open || !exited) {
            clock_gettime(CLOCK_MONOTONIC, &now);
            long elapsed_ms = (now.tv_sec - start.tv_sec) * 1000L + (now.tv_nsec - start.tv_nsec) / 1000000L;
            if (!exited && elapsed_ms >= timeout_ms) {
                kill(pid, SIGKILL);
                timed_out = 1;
                waitpid(pid, &status, 0);
                exited = 1;
                break;
            }
            struct pollfd pfds[2];
            int nfds = 0;
            int out_idx = -1, err_idx = -1;
            if (out_open) { out_idx = nfds; pfds[nfds].fd = out_p[0]; pfds[nfds].events = POLLIN; nfds++; }
            if (err_open) { err_idx = nfds; pfds[nfds].fd = err_p[0]; pfds[nfds].events = POLLIN; nfds++; }
            if (nfds > 0) {
                (void)poll(pfds, (nfds_t)nfds, 50);
                char tmp[4096];
                if (out_idx >= 0 && (pfds[out_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
                    ssize_t n = read(out_p[0], tmp, sizeof(tmp));
                    if (n <= 0) { out_open = 0; }
                    else if (stream_mode) {
                        write_all(cfd, "{\"stream\":\"stdout\",\"data\":\"", 27);
                        write_json_escaped(cfd, tmp, (size_t)n);
                        write_all(cfd, "\"}\n", 3);
                    } else if (stdout_buf && out_len < LOG_CAP) {
                        size_t take = (size_t)n;
                        if (out_len + take > LOG_CAP) take = LOG_CAP - out_len;
                        memcpy(stdout_buf + out_len, tmp, take);
                        out_len += take;
                    }
                }
                if (err_idx >= 0 && (pfds[err_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
                    ssize_t n = read(err_p[0], tmp, sizeof(tmp));
                    if (n <= 0) { err_open = 0; }
                    else if (stream_mode) {
                        write_all(cfd, "{\"stream\":\"stderr\",\"data\":\"", 27);
                        write_json_escaped(cfd, tmp, (size_t)n);
                        write_all(cfd, "\"}\n", 3);
                    } else if (stderr_buf && err_len < LOG_CAP) {
                        size_t take = (size_t)n;
                        if (err_len + take > LOG_CAP) take = LOG_CAP - err_len;
                        memcpy(stderr_buf + err_len, tmp, take);
                        err_len += take;
                    }
                }
            }
            if (!exited) {
                pid_t r = waitpid(pid, &status, WNOHANG);
                if (r == pid) exited = 1;
            }
        }
        close(out_p[0]);
        close(err_p[0]);
        int code = timed_out ? 124 : (WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status));
        if (stream_mode) {
            snprintf(reply, sizeof(reply), "{\"ok\":true,\"exitCode\":%d,\"timedOut\":%s,\"done\":true}\n", code, timed_out ? "true" : "false");
            write_all(cfd, reply, strlen(reply));
        } else {
            snprintf(reply, sizeof(reply), "{\"ok\":true,\"exitCode\":%d,\"timedOut\":%s,\"stdout\":\"", code, timed_out ? "true" : "false");
            write_all(cfd, reply, strlen(reply));
            if (stdout_buf && out_len > 0) write_json_escaped(cfd, stdout_buf, out_len);
            write_all(cfd, "\",\"stderr\":\"", 12);
            if (stderr_buf && err_len > 0) write_json_escaped(cfd, stderr_buf, err_len);
            write_all(cfd, "\"}\n", 3);
            free(stdout_buf);
            free(stderr_buf);
        }
    } else {
        write_all(cfd, "{\"ok\":false,\"error\":\"unknown op\"}\n", 34);
    }
    close(cfd);
}

static void *control_thread(void *arg) {
    (void)arg;
    int lfd = vsock_listen(CONTROL_PORT);
    if (lfd < 0) return NULL;
    for (;;) {
        int cfd = accept4(lfd, NULL, NULL, SOCK_CLOEXEC);
        if (cfd < 0) continue;
        handle_control_conn(cfd);
    }
    return NULL;
}

static void relay_fd(int from, int to) {
    char buf[BUF_SIZE];
    for (;;) {
        ssize_t n = read(from, buf, sizeof(buf));
        if (n <= 0) break;
        if (write_all(to, buf, (size_t)n) < 0) break;
    }
}

static void *http_conn_thread(void *arg) {
    int cfd = *(int *)arg;
    free(arg);
    char head[BUF_SIZE];
    ssize_t n = read(cfd, head, sizeof(head) - 1);
    if (n <= 0) {
        close(cfd);
        return NULL;
    }
    head[n] = '\0';
    if (strncmp(head, "PORT ", 5) != 0) {
        write_all(cfd, "HTTP/1.1 400 Bad Request\r\nContent-Length: 11\r\n\r\nbad header\n", 59);
        close(cfd);
        return NULL;
    }
    char *nl = strchr(head, '\n');
    if (!nl) {
        close(cfd);
        return NULL;
    }
    int port = atoi(head + 5);
    if (port < 1 || port > 65535) {
        write_all(cfd, "HTTP/1.1 400 Bad Request\r\nContent-Length: 13\r\n\r\ninvalid port\n", 61);
        close(cfd);
        return NULL;
    }
    int sfd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (sfd < 0) {
        close(cfd);
        return NULL;
    }
    struct sockaddr_in dst;
    memset(&dst, 0, sizeof(dst));
    dst.sin_family = AF_INET;
    dst.sin_port = htons((uint16_t)port);
    dst.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(sfd, (struct sockaddr *)&dst, sizeof(dst)) < 0) {
        write_all(cfd, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 18\r\n\r\nport not listening", 66);
        close(sfd);
        close(cfd);
        return NULL;
    }
    size_t body_off = (size_t)(nl - head + 1);
    if (body_off < (size_t)n) {
        write_all(sfd, head + body_off, (size_t)n - body_off);
    }
    shutdown(sfd, SHUT_WR);
    relay_fd(sfd, cfd);
    close(sfd);
    close(cfd);
    return NULL;
}

static void *egress_conn_thread(void *arg) {
    int cfd = *(int *)arg;
    free(arg);
    int vfd = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (vfd < 0) {
        write_all(cfd, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 23\r\n\r\nvsock egress unavailable", 72);
        close(cfd);
        return NULL;
    }
    struct sockaddr_vm dst;
    memset(&dst, 0, sizeof(dst));
    dst.svm_family = AF_VSOCK;
    dst.svm_cid = VMADDR_CID_HOST;
    dst.svm_port = EGRESS_PORT;
    if (connect(vfd, (struct sockaddr *)&dst, sizeof(dst)) < 0) {
        write_all(cfd, "HTTP/1.1 403 Forbidden\r\nContent-Length: 25\r\n\r\noutbound internet disabled", 72);
        close(vfd);
        close(cfd);
        return NULL;
    }
    char req[BUF_SIZE];
    ssize_t n = read(cfd, req, sizeof(req));
    if (n > 0) write_all(vfd, req, (size_t)n);
    shutdown(vfd, SHUT_WR);
    relay_fd(vfd, cfd);
    close(vfd);
    close(cfd);
    return NULL;
}

static void *egress_proxy_thread(void *arg) {
    (void)arg;
    int lfd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (lfd < 0) return NULL;
    int yes = 1;
    setsockopt(lfd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(EGRESS_PORT);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (bind(lfd, (struct sockaddr *)&addr, sizeof(addr)) < 0 || listen(lfd, 32) < 0) {
        close(lfd);
        return NULL;
    }
    for (;;) {
        int cfd = accept4(lfd, NULL, NULL, SOCK_CLOEXEC);
        if (cfd < 0) continue;
        int *carg = malloc(sizeof(int));
        if (!carg) { close(cfd); continue; }
        *carg = cfd;
        pthread_t tid;
        if (pthread_create(&tid, NULL, egress_conn_thread, carg) != 0) {
            free(carg);
            close(cfd);
        } else {
            pthread_detach(tid);
        }
    }
    return NULL;
}

static void bring_up_loopback(void) {
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return;
    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    strncpy(ifr.ifr_name, "lo", IFNAMSIZ - 1);
    if (ioctl(fd, SIOCGIFFLAGS, &ifr) == 0) {
        ifr.ifr_flags |= IFF_UP | IFF_RUNNING;
        ioctl(fd, SIOCSIFFLAGS, &ifr);
    }
    close(fd);
}

int main(void) {
    mount_basics();
    bring_up_loopback();
    pthread_t ctrl;
    pthread_create(&ctrl, NULL, control_thread, NULL);
    pthread_detach(ctrl);
    pthread_t egress;
    pthread_create(&egress, NULL, egress_proxy_thread, NULL);
    pthread_detach(egress);

    int lfd = vsock_listen(HTTP_PORT);
    if (lfd < 0) {
        fprintf(stderr, "blade-init: failed to listen on vsock port %d: %s\n", HTTP_PORT, strerror(errno));
        for (;;) pause();
    }
    for (;;) {
        int cfd = accept4(lfd, NULL, NULL, SOCK_CLOEXEC);
        if (cfd < 0) continue;
        int *arg = malloc(sizeof(int));
        if (!arg) {
            close(cfd);
            continue;
        }
        *arg = cfd;
        pthread_t tid;
        if (pthread_create(&tid, NULL, http_conn_thread, arg) != 0) {
            free(arg);
            close(cfd);
        } else {
            pthread_detach(tid);
        }
    }
}
