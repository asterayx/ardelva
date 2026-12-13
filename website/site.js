// Preserve only demo selections across languages. No cookies or external requests.
const language = document.querySelector("#language");
const other = new URL(language.href);
const views = [...document.querySelectorAll('input[name="view"]')];
const tasks = [...document.querySelectorAll("[data-task]")];
const columns = document.querySelectorAll(".columns section");
const current = new URL(location.href);
const view = views.find(radio => radio.value === current.searchParams.get("view"));
if (view) view.checked = true;
const done = current.searchParams.get("done");
const cards = tasks.map((task, index) => {
  const card = document.querySelector('[data-card="' + task.dataset.task + '"]');
  const origin = task.defaultChecked ? columns[0] : card.parentElement;
  if (done?.length === tasks.length && /^[01]+$/.test(done)) task.checked = done[index] === "1";
  return { task, card, origin };
});

function updateDemo() {
  const selected = views.find(radio => radio.checked).value;
  const state = tasks.map(task => Number(task.checked)).join("");
  if (selected === "notes") other.searchParams.delete("view");
  else other.searchParams.set("view", selected);
  if (tasks.every(task => task.defaultChecked === task.checked)) other.searchParams.delete("done");
  else other.searchParams.set("done", state);
  for (const { task, card, origin } of cards) {
    (task.checked ? columns[2] : origin).append(card);
  }
  language.href = other.href;
}

function updateSection() {
  const target = document.getElementById(location.hash.slice(1));
  if (target instanceof HTMLDetailsElement) target.open = true;
  other.hash = target ? location.hash : "";
  language.href = other.href;
}
document.querySelector(".workspace").addEventListener("change", updateDemo);
window.addEventListener("hashchange", updateSection);
window.addEventListener("pageshow", updateDemo);
document.querySelector('a[href="#private"]').addEventListener("click", () => {
  document.getElementById("private").open = true;
});
language.addEventListener("click", () => {
  // Near the bottom there may be too little room to align an FAQ with the header.
  const question = [...document.querySelectorAll("details[open]")].find(el => {
    const rect = el.getBoundingClientRect();
    return rect.top < innerHeight && rect.bottom > 80;
  });
  const section = question ?? [...document.querySelectorAll("main [id]")].find(el => {
    const rect = el.getBoundingClientRect();
    return rect.top <= 120 && rect.bottom > 120;
  });
  other.hash = section?.id || "";
  language.href = other.href;
});
updateDemo();
updateSection();
