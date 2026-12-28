/**
 * Exports a self-contained HTML report document to PDF via the browser's
 * native A4 print engine (`@media print` rules), producing crisp vector text,
 * exact badge colors, and clean pagination without external libraries.
 */

export function sanitizePdfTitle(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/\.pdf$/i, "")
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .slice(0, 96);
  return cleaned || "LLMCheck-Report";
}

export function printIframeAsPdf(
  iframe: HTMLIFrameElement,
  suggestedTitle: string,
): boolean {
  const win = iframe.contentWindow;
  if (!win) return false;

  const prevTitle = document.title;
  const pdfTitle = sanitizePdfTitle(suggestedTitle);
  document.title = pdfTitle;

  const restore = () => {
    document.title = prevTitle;
  };

  let restored = false;
  const safeRestore = () => {
    if (restored) return;
    restored = true;
    restore();
  };

  win.addEventListener("afterprint", safeRestore, { once: true });
  window.addEventListener("afterprint", safeRestore, { once: true });
  window.setTimeout(safeRestore, 2500);

  win.focus();
  win.print();
  return true;
}

export function printHtmlAsPdf(html: string, suggestedTitle: string): void {
  const iframe = document.createElement("iframe");
  iframe.setAttribute("aria-hidden", "true");
  iframe.style.position = "fixed";
  iframe.style.right = "0";
  iframe.style.bottom = "0";
  iframe.style.width = "1024px";
  iframe.style.height = "0";
  iframe.style.border = "0";
  iframe.style.opacity = "0";
  iframe.style.pointerEvents = "none";

  const cleanup = () => {
    if (iframe.parentNode) {
      iframe.parentNode.removeChild(iframe);
    }
  };

  let cleaned = false;
  const safeCleanup = () => {
    if (cleaned) return;
    cleaned = true;
    window.setTimeout(cleanup, 400);
  };

  iframe.onload = () => {
    const win = iframe.contentWindow;
    if (!win) {
      safeCleanup();
      return;
    }
    win.addEventListener("afterprint", safeCleanup, { once: true });
    // Wait two animation frames so inline report scripts finish DOM rendering.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        printIframeAsPdf(iframe, suggestedTitle);
      });
    });
  };

  // Fallback cleanup if the user cancels or afterprint does not fire.
  window.setTimeout(safeCleanup, 60_000);

  iframe.srcdoc = html;
  document.body.appendChild(iframe);
}
