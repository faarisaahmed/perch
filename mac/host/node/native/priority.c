// Raises the thread that loads it (the host's only JavaScript thread) to a fixed priority of 63, the highest an
// ordinary program may set: above every other program's windows (46-47), below what draws the screen (79) and plays
// sound (97). See src/priority.mjs for why. A Node add-on with nothing to call: loading it is the whole job. Built by
// host/scripts/build-priority.sh; needs no Node headers.
#include <pthread.h>
#include <sched.h>

__attribute__((visibility("default"))) void *napi_register_module_v1(void *env, void *exports) {
  (void)env;
  struct sched_param p;
  int policy;
  if (pthread_getschedparam(pthread_self(), &policy, &p) == 0 && p.sched_priority < 63) {
    int was = p.sched_priority;
    p.sched_priority = 63;
    if (pthread_setschedparam(pthread_self(), SCHED_RR, &p) != 0 && was < 47) { // 47: the most with macOS's usual scheduling
      p.sched_priority = 47;
      pthread_setschedparam(pthread_self(), SCHED_OTHER, &p);
    }
  }
  return exports;
}
