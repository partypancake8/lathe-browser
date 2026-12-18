// The blocker hands back each scriptlet as a standalone script whose helper functions (proxyApplyFn, safeSelf, ...)
// are top-level declarations that keep state on themselves. Run one after another in the page's global scope, a
// second scriptlet redeclares those helpers over the first one's: the first scriptlet's Function.prototype.toString
// and fetch wrappers then read the second one's state and call themselves until the stack overflows (chatgpt.com's
// login page stopped at a spinner on "Maximum call stack size exceeded"). Each scriptlet gets its own function scope.

/** wrap one scriptlet so its helper declarations stay private to it */
export function scopedScriptlet(code: string): string {
  return `(function () {\n${code}\n})();`
}

/** a script that adds hiding rules to a frame's document (insertCSS reaches only a tab's top document) */
export function frameStyleScript(css: string): string {
  return `(() => { const add = () => { const s = document.createElement('style'); s.setAttribute('data-swyr-cosmetic', ''); s.textContent = ${JSON.stringify(css)}; (document.head || document.documentElement).appendChild(s) }; if (document.documentElement) add(); else document.addEventListener('readystatechange', add, { once: true }) })()`
}
