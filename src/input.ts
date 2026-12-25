/** Tell the worker when the page is hidden and shown. A page opened in a
 * background tab is hidden before anything changes, so that is said at once. */
export function reportVisibility(doc: Document, report: (hidden: boolean) => void): void {
  doc.addEventListener("visibilitychange", () => report(doc.hidden));
  if (doc.hidden) report(true);
}
