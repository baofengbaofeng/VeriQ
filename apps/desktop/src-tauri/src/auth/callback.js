// Discard the single-use query before displaying the result. Older clients omit the presentation fragment.
const preference = /^#(zh|en)-(light|dark)$/.exec(location.hash);
history.replaceState(null, "", "/callback");
const language = preference?.[1] ?? (/^zh\b/i.test(navigator.language) ? "zh" : "en");
const theme = preference?.[2] ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
document.documentElement.lang = language;
document.documentElement.dataset.theme = theme;
document.title = language === "zh" ? "请返回 VeriQ 桌面端" : "Return to VeriQ Desktop";
