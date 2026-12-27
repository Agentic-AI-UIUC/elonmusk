// Runs in the browser VM: passes connections from the host's private socket (virtio-vsock) to the VM's own SSH.
// Tart's built-in exec channel drops under load (100 MB either way), and macOS keeps background services off the VM network.
#include <arpa/inet.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/vsock.h>
#include <unistd.h>

struct pair { int from, to; };

static void *pump(void *arg) {
  struct pair p = *(struct pair *)arg;
  char *buf = malloc(1 << 16);
  ssize_t n;
  while (buf && (n = read(p.from, buf, 1 << 16)) > 0)
    for (ssize_t off = 0; off < n;) {
      ssize_t w = write(p.to, buf + off, n - off);
      if (w <= 0) goto end;
      off += w;
    }
end:
  free(buf);
  shutdown(p.to, SHUT_WR);
  shutdown(p.from, SHUT_RD);
  return NULL;
}

static void *serve(void *arg) {
  int host = (int)(intptr_t)arg, ssh = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in to = {.sin_len = sizeof to, .sin_family = AF_INET, .sin_port = htons(22), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  if (ssh >= 0 && !connect(ssh, (struct sockaddr *)&to, sizeof to)) {
    struct pair in = {host, ssh}, out = {ssh, host};
    pthread_t t;
    if (!pthread_create(&t, NULL, pump, &in)) { pump(&out); pthread_join(t, NULL); }
  }
  if (ssh >= 0) close(ssh);
  close(host);
  return NULL;
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);
  int s = socket(AF_VSOCK, SOCK_STREAM, 0);
  struct sockaddr_vm at = {.svm_len = sizeof at, .svm_family = AF_VSOCK, .svm_port = argc > 1 ? atoi(argv[1]) : 4022, .svm_cid = VMADDR_CID_ANY};
  if (s < 0 || bind(s, (struct sockaddr *)&at, sizeof at) || listen(s, 16)) return 1;
  for (;;) {
    int c = accept(s, NULL, NULL);
    if (c < 0) { usleep(100000); continue; }
    pthread_t t;
    if (pthread_create(&t, NULL, serve, (void *)(intptr_t)c)) close(c); else pthread_detach(t);
  }
}
