(() => {
  const REQUEST = "blueviral.status.request";
  const UPDATE = "blueviral.provider.status";

  const providerForHost = (host) => {
    if (host === "labs.google") return "google_flow";
    if (host === "grok.com") return "grok";
    if (host === "tiktok.com" || host.endsWith(".tiktok.com")) return "tiktok";
    return null;
  };

  const PROVIDER = providerForHost(location.hostname);
  if (!PROVIDER) return;

  const SELECTORS = {
    google_flow: {
      signedIn: ["[data-ogsr-up]", "a[href*='SignOutOptions']", "button[aria-label*='Google Account']"],
      signedOut: ["a[href*='accounts.google.com/ServiceLogin']", "a[href*='accounts.google.com/signin']"],
    },
    grok: {
      signedIn: ["[data-testid='SideNav_AccountSwitcher_Button']", "a[href='/settings']", "button[aria-label='Profile']"],
      signedOut: ["a[href='/sign-in']", "a[href*='/i/flow/login']", "a[href*='accounts.x.com']"],
    },
    tiktok: {
      signedIn: ["[data-e2e='profile-icon']", "[data-e2e='nav-profile']", "a[href*='/tiktokstudio/']"],
      signedOut: ["a[href*='/login']", "button[data-e2e='top-login-button']"],
    },
  };

  function hasAny(selectors) {
    return selectors.some((selector) => document.querySelector(selector));
  }

  function loginState() {
    const rules = SELECTORS[PROVIDER];
    if (hasAny(rules.signedIn)) return "signed_in";
    if (hasAny(rules.signedOut)) return "signed_out";
    return "unknown";
  }

  function snapshot() {
    return { provider: PROVIDER, loginState: loginState() };
  }

  let previous = "";
  let timer = null;
  function publishIfChanged() {
    const state = loginState();
    if (state === previous) return;
    previous = state;
    chrome.runtime.sendMessage({ type: UPDATE, provider: PROVIDER, loginState: state }).catch(() => {});
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== REQUEST) return;
    sendResponse(snapshot());
  });

  const observer = new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(publishIfChanged, 400);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
  document.addEventListener("visibilitychange", publishIfChanged);
  publishIfChanged();
})();
