/* What Blood's library cannot do with descriptors: keep one open for a process that is started, send
 * one to a process that runs, and open one again. A message is one byte that says what the descriptor is, and the
 * descriptor. */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/utsname.h>
#include <time.h>
#include <unistd.h>

union control { char bytes[CMSG_SPACE(sizeof(int))]; struct cmsghdr align; };

int blade_inherit(int fd) { return fcntl(fd, F_SETFD, 0); }

/* Take the address with the connection. No second system call in front's jail. */
int blade_accept_client(int listener, uint8_t *ip, size_t size) {
    struct sockaddr_storage peer;
    socklen_t len = sizeof peer;
    int fd = accept4(listener, (struct sockaddr *)&peer, &len, SOCK_NONBLOCK | SOCK_CLOEXEC);
    if (fd < 0) return -1;
    int family = peer.ss_family;
    const void *addr;
    if (family == AF_INET) {
        addr = &((struct sockaddr_in *)&peer)->sin_addr;
    } else {
        const struct in6_addr *v6 = &((struct sockaddr_in6 *)&peer)->sin6_addr;
        addr = v6;
        if (IN6_IS_ADDR_V4MAPPED(v6)) {
            family = AF_INET;
            addr = v6->s6_addr + 12;
        }
    }
    if (inet_ntop(family, addr, (char *)ip, size)) return fd;
    close(fd);
    return -1;
}

int blade_give(int link, uint8_t what, int fd) {
    union control control = {0};
    struct iovec body = {&what, 1};
    struct msghdr message = {.msg_iov = &body, .msg_iovlen = 1, .msg_control = &control, .msg_controllen = sizeof control};
    struct cmsghdr *head = CMSG_FIRSTHDR(&message);
    head->cmsg_level = SOL_SOCKET;
    head->cmsg_type = SCM_RIGHTS;
    head->cmsg_len = CMSG_LEN(sizeof fd);
    memcpy(CMSG_DATA(head), &fd, sizeof fd);
    ssize_t n;
    /* One who does not read must not hold this process up. */
    do n = sendmsg(link, &message, MSG_NOSIGNAL | MSG_DONTWAIT); while (n < 0 && errno == EINTR);
    return n < 0 ? -1 : 0;
}

/* The error output of this process and its children, if that is a terminal, is only for writing from
 * now on. A terminal gives everyone the same descriptor, from which one can read what is typed. */
int blade_unread_terminal(void) {
    if (!isatty(STDERR_FILENO)) return 0;
    int fd = open("/proc/self/fd/2", O_WRONLY | O_NOCTTY | O_CLOEXEC);
    if (fd < 0) return -1;
    int moved = dup2(fd, STDERR_FILENO);
    close(fd);
    return moved < 0 ? -1 : 0;
}

/* The descriptor times 256 plus the byte. Does not wait. */
int64_t blade_take(int link) {
    uint8_t what = 0;
    union control control = {0};
    struct iovec body = {&what, 1};
    struct msghdr message = {.msg_iov = &body, .msg_iovlen = 1, .msg_control = &control, .msg_controllen = sizeof control};
    ssize_t n;
    do n = recvmsg(link, &message, MSG_DONTWAIT | MSG_CMSG_CLOEXEC); while (n < 0 && errno == EINTR);
    if (n < 0) return -1;
    struct cmsghdr *head = CMSG_FIRSTHDR(&message);
    int fd;
    if (n == 0 || head == NULL || head->cmsg_level != SOL_SOCKET || head->cmsg_type != SCM_RIGHTS || head->cmsg_len != CMSG_LEN(sizeof fd)) {
        errno = EPIPE;
        return -1;
    }
    memcpy(&fd, CMSG_DATA(head), sizeof fd);
    return (int64_t)fd << 8 | what;
}

/* Lowers both soft and hard RLIMIT_NPROC to at most `max`. Linux only counts RLIMIT_NPROC per user
 * namespace since 5.14; on older kernels it counts every process of the user outside the jail, so
 * lowering it there would break startup on a busy machine. */
int blade_limit_threads(uint64_t max) {
    struct utsname u;
    int major = 0, minor = 0;
    if (uname(&u) != 0 || sscanf(u.release, "%d.%d", &major, &minor) != 2) return -1;
    if (major < 5 || (major == 5 && minor < 14)) return 0;
    struct rlimit rl;
    if (getrlimit(RLIMIT_NPROC, &rl) != 0) return -1;
    rlim_t cap = (rl.rlim_max == RLIM_INFINITY || max < (uint64_t)rl.rlim_max) ? (rlim_t)max : rl.rlim_max;
    rl.rlim_cur = cap;
    rl.rlim_max = cap;
    return setrlimit(RLIMIT_NPROC, &rl);
}

/* The time that the calling thread has spent on a processor. */
uint64_t blade_thread_ns(void) {
    struct timespec t;
    clock_gettime(CLOCK_THREAD_CPUTIME_ID, &t);
    return (uint64_t)t.tv_sec * 1000000000 + (uint64_t)t.tv_nsec;
}
