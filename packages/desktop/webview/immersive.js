// Immersive mode: the single source of truth is the app's #hr-root[data-hr-immersive] (i / Esc /
// the bottom-bar button all feed into this one attribute). The shell only does two things: mirror
// the attribute as body[data-hrd-immersive] so workbench.css can hide the desktop chrome (the
// bottom bar is positioned with !important and must be hidden by the shell itself), and give the
// native menu an exit on the same path as the app button.
const hrd = window.__hrd;

function immersiveOn() {
  const root = document.getElementById("hr-root");
  return Boolean(root && root.hasAttribute("data-hr-immersive"));
}

function applyImmersiveChrome(on) {
  if (on) document.body.setAttribute("data-hrd-immersive", "");
  else document.body.removeAttribute("data-hrd-immersive");
}

function toggleImmersive() {
  // Every entry/exit path (i, Esc, this click) goes through the app's single intent —
  // the desktop does not open a second state machine, so the two paths can never diverge.
  const btn = document.getElementById("hr-immersive-btn");
  if (btn) {
    btn.click();
    return;
  }
  if (!immersiveOn()) hrd.showToast("当前页面不支持沉浸模式", true);
}

function wireImmersiveSync() {
  const root = document.getElementById("hr-root");
  if (!root || hrd.state.immersiveWired) return;
  hrd.state.immersiveWired = true;
  const obs = new MutationObserver(() => applyImmersiveChrome(immersiveOn()));
  obs.observe(root, { attributes: true, attributeFilter: ["data-hr-immersive"] });
  applyImmersiveChrome(immersiveOn());
}

Object.assign(hrd, {
  applyImmersiveChrome,
  toggleImmersive,
  wireImmersiveSync,
});
