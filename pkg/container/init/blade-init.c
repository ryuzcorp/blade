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
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/reboot.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#define CONTROL_PORT 1024
#define HTTP_PORT 1025
#define BUF_SIZE 65536

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pid_t g_child_pid = -1;
static int g_exit_code = 0;
static int g_running = 0;

static void mount_basics(void) {
    mkdir("/proc", 0555);
    mkdir("/sys", 0555);
    mkdir("/dev", 0755);
    mkdir("/tmp", 01777);
    mount("proc", "/proc", "proc", MS_NOSUID | MS_NOEXEC | MS_NODEV, NULL);
    mount("sysfs", "/sys", "sysfs", MS_NOSUID | MS_NOEXEC | MS_NODEV, NULL);
    mount("tmpfs", "/tmp", "tmpfs", MS_NOSUID | MS_NODEV, "size=64m");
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
        pid_t pid = fork();
        if (pid == 0) {
            execvp(argv[0], argv);
            _exit(127);
        } else if (pid > 0) {
            g_child_pid = pid;
            g_running = 1;
            g_exit_code = 0;
            pthread_t tid;
            if (pthread_create(&tid, NULL, reap_child, NULL) == 0) pthread_detach(tid);
            pthread_mutex_unlock(&g_mu);
            snprintf(reply, sizeof(reply), "{\"ok\":true,\"running\":true,\"pid\":%d}\n", pid);
            write_all(cfd, reply, strlen(reply));
        } else {
            pthread_mutex_unlock(&g_mu);
            write_all(cfd, "{\"ok\":false,\"error\":\"fork failed\"}\n", 35);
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

int main(void) {
    mount_basics();
    pthread_t ctrl;
    pthread_create(&ctrl, NULL, control_thread, NULL);
    pthread_detach(ctrl);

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
