export const SCRIPT_BLOCK_PROVIDERS = [
  {
    pattern:
      "google-analytics\\.com|googletagmanager\\.com/gtag/js|googletagmanager\\.com/gtm\\.js|region1\\.google-analytics\\.com",
    categories: ["analytics"],
  },
  {
    pattern:
      "googleadservices\\.com|googlesyndication\\.com|pagead/|google\\.com/pagead/|doubleclick\\.net|googleads\\.g\\.doubleclick\\.net",
    categories: ["marketing"],
  },
  {
    pattern:
      "connect\\.facebook\\.net|facebook\\.com/tr|pixel\\.facebook\\.com|fbevents\\.js",
    categories: ["marketing"],
  },
  {
    pattern: "bing\\.com|bat\\.bing\\.com|linkedin\\.com/px|snap\\.licdn\\.com",
    categories: ["marketing"],
  },
  {
    pattern: "analytics\\.tiktok\\.com|tiktok\\.com/i18n/pixel",
    categories: ["marketing"],
  },
  {
    pattern: "platform\\.twitter\\.com|twimg\\.com|t\\.co/1/i/adsct",
    categories: ["marketing"],
  },
  { pattern: "pintrk\\.js|ct\\.pinterest\\.com", categories: ["marketing"] },
  {
    pattern: "sc-static\\.net/scevent|tr\\.snapchat\\.com",
    categories: ["marketing"],
  },
  {
    pattern: "redditstatic\\.com/ads|reddit\\.com/api/v1/pixel",
    categories: ["marketing"],
  },
  {
    pattern:
      "amazon-adsystem\\.com|media\\.amazon\\.com|dsp\\.amazon|criteo\\.com|taboola\\.com|outbrain\\.com|widgets\\.outbrain\\.com",
    categories: ["marketing"],
  },
  {
    pattern:
      "hotjar\\.com|clarity\\.ms|fullstory\\.com|heap-analytics\\.com|cdn\\.heap|mixpanel\\.com|amplitude\\.com|segment\\.com|segment\\.io|cdn\\.segment|posthog\\.com|app\\.posthog",
    categories: ["analytics", "behavioral"],
  },
  {
    pattern:
      "intercom\\.io|intercomcdn\\.com|drift\\.com|js\\.driftt\\.com|zendesk\\.com/embeddable|zdassets\\.com",
    categories: ["marketing", "preferences"],
  },
  {
    pattern:
      "hubspot\\.com|hs-scripts\\.com|hsforms\\.com|hs-analytics\\.net|hs-banner\\.com|hscollectedforms\\.net|hsadspixel\\.net|usemessages\\.com|marketo\\.com|mktoresp\\.com|pardot\\.com|go\\.pardot|list-manage\\.com|klaviyo\\.com|static\\.klaviyo",
    categories: ["marketing"],
  },
  {
    pattern:
      "player\\.vimeo\\.com|vimeo\\.com/api/player|wistia\\.com|fast\\.wistia",
    categories: ["marketing"],
  },
  {
    pattern: "spotify\\.com/embed|soundcloud\\.com/player",
    categories: ["marketing"],
  },
  {
    pattern: "yahoo\\.com|yimg\\.com|advertising\\.com|gemini\\.yahoo\\.com",
    categories: ["marketing"],
  },
  {
    pattern: "yandex\\.ru/metrika|mc\\.yandex|vk\\.com/js|top-fwz1\\.mail\\.ru",
    categories: ["analytics", "marketing"],
  },
  {
    pattern:
      "omniture\\.com|adobedtm\\.com|demdex\\.net|tt.omtrdc\\.net|mbox\\.js",
    categories: ["analytics", "marketing"],
  },
  {
    pattern:
      "quantcast\\.com|quantserve\\.com|liveramp\\.com|rlcdn\\.com|thetradedesk\\.com|adsrvr\\.org",
    categories: ["marketing"],
  },
  {
    pattern:
      "braze\\.com|sdk\\.braze|appboycdn\\.com|iterable\\.com|api\\.iterable",
    categories: ["marketing"],
  },
  {
    pattern:
      "newrelic\\.com|nr-data\\.net|datadoghq-browser-agent|datadoghq\\.com",
    categories: ["analytics"],
  },
  { pattern: "sentry\\.io|browser.sentry-cdn", categories: ["analytics"] },
  {
    pattern: "matomo\\.php|plausible\\.io|usefathom\\.com|cdn\\.usefathom",
    categories: ["analytics"],
  },
  {
    pattern: "static\\.cloudflareinsights\\.com|cloudflareinsights\\.com",
    categories: ["analytics"],
  },
  {
    pattern:
      "mouseflow\\.com|cdn\\.mouseflow|luckyorange\\.com|cdn\\.luckyorange|crazyegg\\.com|cdn\\.crazyegg|inspectlet\\.com|cdn\\.inspectlet",
    categories: ["analytics", "behavioral"],
  },
  {
    pattern:
      "chartbeat\\.com|static\\.chartbeat|parsely\\.com|cdn\\.parsely|piano\\.io|tealiumiq\\.com|tags\\.tiqcdn|ensighten\\.com",
    categories: ["analytics", "marketing"],
  },
  {
    pattern: "shopify\\.com/s/javascripts|monorail-edge\\.shopifysvc\\.com",
    categories: ["marketing", "analytics"],
  },
  {
    pattern:
      "calendly\\.com/assets|assets\\.calendly|typeform\\.com|tally\\.so",
    categories: ["preferences", "marketing"],
  },
  {
    pattern: "maps\\.googleapis\\.com/maps/api/js[?]",
    categories: ["preferences"],
  },
  {
    pattern:
      "rb2b\\.com|reb2b\\.com|ddwl4m2hdecbv\\.cloudfront\\.net|b2bjsstore|liadm\\.com|liveintent\\.com",
    categories: ["marketing"],
  },
  { pattern: "6sc\\.co|6sense\\.com", categories: ["marketing"] },
];
