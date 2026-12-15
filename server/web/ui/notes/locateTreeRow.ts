export function locateTreeRow(container: HTMLElement, key: string, onFound?: (row: HTMLElement) => void) {
  // Space contents arrive asynchronously. Stop watching as soon as the requested row mounts.
  const selector = '[data-tree-key="' + CSS.escape(key) + '"]';
  const find = () => {
    const row = container.querySelector<HTMLElement>(selector);
    if (!row) return;
    observer.disconnect();
    row.scrollIntoView({block:"center"});
    if (!row.classList.contains("active") && !matchMedia("(prefers-reduced-motion: reduce)").matches)
      row.animate([{backgroundColor:"var(--action-bg)"},{backgroundColor:"transparent"}],{duration:900});
    onFound?.(row);
  };
  const observer = new MutationObserver(find);
  observer.observe(container, {childList:true, subtree:true});
  find();
  return () => observer.disconnect();
}
