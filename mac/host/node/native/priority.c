// Raises the thread that loads it (the host's only JavaScript thread) to priority 47, about where the app's own
// user-interactive threads run. See src/priority.mjs for why. A Node add-on with nothing to call: loading it is the
// whole job. Built by host/scripts/build-priority.sh; needs no Node headers.
#include <pthread.h>
#include <sched.h>

__attribute__((visibility("default"))) void *napi_register_module_v1(void *env, void *exports) {
  (void)env;
  struct sched_param p;
  int policy;
  if (pthread_getschedparam(pthread_self(), &policy, &p) == 0 && p.sched_priority < 47) {
    p.sched_priority = 47;
    pthread_setschedparam(pthread_self(), SCHED_OTHER, &p);
  }
  return exports;
}
