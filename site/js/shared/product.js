// Perch's own settings for the shared protocol (github.com/perch-nest/core): where Perch's website lives (passkeys are
// made for RP_ID, and Macs accept sign-ins from APP_ORIGIN) and Perch's own meeting points. The only file in
// site/js/shared/ that is Perch's: the rest comes from core (scripts/sync-core.mjs) and is changed there.
export const APP_ORIGIN = 'https://just-rice.github.io';
export const RP_ID = 'just-rice.github.io';
export const SITE_URL = 'https://just-rice.github.io/perch/';
export const CONNECT_URL = 'https://just-rice.github.io/perch/connect.html';
export const TOPIC_PREFIX = 'perch/v1/';
export const CLIENT_PREFIX = 'perch-';
