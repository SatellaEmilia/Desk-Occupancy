const utc = { timeZone: "UTC", calendar: "gregory" };
const fullDate = new Intl.DateTimeFormat(undefined, { ...utc, dateStyle: "full" });
const shortDate = new Intl.DateTimeFormat(undefined, { ...utc, dateStyle: "medium" });
const monthYear = new Intl.DateTimeFormat(undefined, { ...utc, month: "long", year: "numeric" });
const monthName = new Intl.DateTimeFormat(undefined, { ...utc, month: "long" });
const weekday = new Intl.DateTimeFormat(undefined, { ...utc, weekday: "short" });
const longWeekday = new Intl.DateTimeFormat(undefined, { ...utc, weekday: "long" });
const dayNumber = new Intl.NumberFormat(undefined, { useGrouping: false });

const toDate = value => new Date(`${value}T12:00:00Z`);
const iso = date => date.toISOString().slice(0, 10);
const firstDate = toDate("0001-01-01");
const firstOfMonth = date => toDate(`${iso(date).slice(0, 7)}-01`);

function addDays(date, count) {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + count);
  return result;
}

function addMonths(date, count) {
  const result = firstOfMonth(date);
  result.setUTCMonth(result.getUTCMonth() + count);
  const lastDay = new Date(result);
  lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0);
  result.setUTCDate(Math.min(date.getUTCDate(), lastDay.getUTCDate()));
  return result;
}

export function enhanceReportDate(input) {
  if (typeof HTMLElement.prototype.showPopover !== "function") return () => {};

  const template = document.createElement("template");
  template.innerHTML = `
    <button type="button" class="calendar-trigger" popovertarget="reportCalendar"
      aria-haspopup="dialog" aria-controls="reportCalendar" aria-expanded="false" disabled>
      <span class="calendar-icon" aria-hidden="true"></span>
      <span class="calendar-label">Choose date</span>
    </button>
    <div id="reportCalendar" class="calendar-popover" role="dialog" aria-labelledby="reportCalendarMonth" popover>
      <div class="calendar-header">
        <h2 id="reportCalendarMonth" class="calendar-month" aria-live="polite"></h2>
        <div class="calendar-navigation">
          <button type="button" class="calendar-nav date-step previous" aria-label="Previous month"></button>
          <button type="button" class="calendar-nav date-step next" aria-label="Next month"></button>
        </div>
      </div>
      <table class="calendar-grid" role="grid" aria-labelledby="reportCalendarMonth">
        <thead><tr></tr></thead>
        <tbody></tbody>
      </table>
      <div class="calendar-footer">
        <button type="button" class="calendar-today">Today</button>
        <button type="button" class="calendar-jump-toggle" aria-expanded="false"
          aria-controls="reportCalendarJump">Jump to month</button>
      </div>
      <form class="calendar-jump" id="reportCalendarJump" hidden>
        <label>Month <select class="calendar-jump-month" required></select></label>
        <label>Year <input class="calendar-jump-year" type="number" inputmode="numeric" min="1" required></label>
        <button type="submit" class="calendar-jump-go">Go</button>
      </form>
    </div>`;

  const trigger = template.content.querySelector(".calendar-trigger");
  const label = trigger.querySelector(".calendar-label");
  const panel = template.content.querySelector(".calendar-popover");
  const heading = panel.querySelector(".calendar-month");
  const previous = panel.querySelector(".calendar-nav.previous");
  const next = panel.querySelector(".calendar-nav.next");
  const table = panel.querySelector(".calendar-grid");
  const weekdays = table.tHead.rows[0];
  const body = table.tBodies[0];
  const today = panel.querySelector(".calendar-today");
  const jumpToggle = panel.querySelector(".calendar-jump-toggle");
  const jump = panel.querySelector(".calendar-jump");
  const jumpMonth = panel.querySelector(".calendar-jump-month");
  const jumpYear = panel.querySelector(".calendar-jump-year");
  let selected;
  let maximum;
  let viewedMonth;
  let focusedDay;

  for (let index = 0; index < 7; index++) {
    const date = addDays(toDate("2024-01-07"), index);
    const cell = document.createElement("th");
    cell.scope = "col";
    cell.setAttribute("aria-label", longWeekday.format(date));
    cell.textContent = weekday.format(date);
    weekdays.append(cell);
  }
  for (let index = 0; index < 12; index++) {
    jumpMonth.add(new Option(monthName.format(addMonths(toDate("2024-01-01"), index)), index));
  }
  input.after(template.content);
  input.hidden = true;

  function clamp(date) {
    if (date < firstDate) return firstDate;
    if (date > maximum) return maximum;
    return date;
  }

  function setGridFocus(date, focus = true) {
    focusedDay = date;
    body.querySelector(".calendar-day[tabindex='0']")?.setAttribute("tabindex", "-1");
    const button = body.querySelector(`.calendar-day[data-date="${iso(date)}"]`);
    button.tabIndex = 0;
    if (focus) button.focus({ preventScroll: true });
  }

  function renderGrid() {
    heading.textContent = monthYear.format(viewedMonth);
    previous.disabled = viewedMonth <= firstDate;
    next.disabled = viewedMonth >= firstOfMonth(maximum);
    const start = addDays(viewedMonth, -viewedMonth.getUTCDay());
    const rows = document.createDocumentFragment();
    for (let week = 0; week < 6; week++) {
      const row = document.createElement("tr");
      for (let day = 0; day < 7; day++) {
        const date = addDays(start, week * 7 + day);
        const value = iso(date);
        const cell = row.insertCell();
        const button = document.createElement("button");
        button.type = "button";
        button.className = "calendar-day";
        button.dataset.date = value;
        button.tabIndex = -1;
        button.disabled = date < firstDate || date > maximum;
        button.toggleAttribute("data-outside", date.getUTCMonth() !== viewedMonth.getUTCMonth());
        button.textContent = dayNumber.format(date.getUTCDate());
        button.setAttribute("aria-label", fullDate.format(date));
        cell.setAttribute("aria-selected", String(value === selected));
        if (+date === +maximum) button.setAttribute("aria-current", "date");
        cell.append(button);
      }
      rows.append(row);
    }
    body.replaceChildren(rows);
    setGridFocus(focusedDay, false);
  }

  function position() {
    if (!panel.matches(":popover-open")) return;
    const anchor = trigger.parentElement.getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    const { clientWidth, clientHeight } = document.documentElement;
    const gap = 8;
    const inset = 12;
    const below = anchor.bottom + gap;
    const above = anchor.top - gap - bounds.height;
    const top = below + bounds.height <= clientHeight - inset || above < inset ? below : above;
    panel.style.setProperty("--calendar-left", `${Math.max(inset, Math.min(anchor.left, clientWidth - bounds.width - inset))}px`);
    panel.style.setProperty("--calendar-top", `${Math.max(inset, Math.min(top, clientHeight - bounds.height - inset))}px`);
  }

  function viewDay(date, focus) {
    const bounded = clamp(date);
    if (+firstOfMonth(bounded) !== +viewedMonth) {
      viewedMonth = firstOfMonth(bounded);
      focusedDay = bounded;
      renderGrid();
    }
    setGridFocus(bounded, focus);
  }

  function changeMonth(count, button) {
    viewDay(addMonths(focusedDay, count), false);
    if (button.disabled) setGridFocus(focusedDay);
  }

  function selectDate(date) {
    const value = iso(date);
    panel.hidePopover();
    trigger.focus({ preventScroll: true });
    if (value === input.value) return;
    input.value = value;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function setJumpOpen(open) {
    jump.hidden = !open;
    jumpToggle.setAttribute("aria-expanded", String(open));
    if (open) {
      jumpMonth.value = viewedMonth.getUTCMonth();
      jumpYear.value = viewedMonth.getUTCFullYear();
      jumpYear.max = maximum.getUTCFullYear();
      limitJumpMonths();
    }
  }

  function limitJumpMonths() {
    const lastMonth = jumpYear.valueAsNumber === maximum.getUTCFullYear() ? maximum.getUTCMonth() : 11;
    for (const option of jumpMonth.options) option.disabled = Number(option.value) > lastMonth;
    if (Number(jumpMonth.value) > lastMonth) jumpMonth.value = lastMonth;
  }

  panel.addEventListener("beforetoggle", event => {
    const open = event.newState === "open";
    trigger.setAttribute("aria-expanded", String(open));
    if (!open) return;
    focusedDay = clamp(toDate(selected));
    viewedMonth = firstOfMonth(focusedDay);
    setJumpOpen(false);
    renderGrid();
  });
  trigger.addEventListener("click", event => {
    event.preventDefault();
    if (panel.matches(":popover-open")) {
      panel.hidePopover();
      return;
    }
    panel.showPopover({ source: trigger });
    position();
    setGridFocus(focusedDay);
  });
  panel.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    panel.hidePopover();
    trigger.focus({ preventScroll: true });
  });
  body.addEventListener("keydown", event => {
    const date = toDate(event.target.dataset.date);
    let target;
    switch (event.key) {
      case "ArrowLeft": target = addDays(date, -1); break;
      case "ArrowRight": target = addDays(date, 1); break;
      case "ArrowUp": target = addDays(date, -7); break;
      case "ArrowDown": target = addDays(date, 7); break;
      case "Home": target = addDays(date, -date.getUTCDay()); break;
      case "End": target = addDays(date, 6 - date.getUTCDay()); break;
      case "PageUp": target = addMonths(date, event.shiftKey ? -12 : -1); break;
      case "PageDown": target = addMonths(date, event.shiftKey ? 12 : 1); break;
      default: return;
    }
    event.preventDefault();
    viewDay(target, true);
  });
  body.addEventListener("click", event => {
    const date = event.target.closest(".calendar-day")?.dataset.date;
    if (date) selectDate(toDate(date));
  });
  previous.addEventListener("click", () => changeMonth(-1, previous));
  next.addEventListener("click", () => changeMonth(1, next));
  today.addEventListener("click", () => selectDate(maximum));
  jumpToggle.addEventListener("click", () => {
    setJumpOpen(jump.hidden);
    position();
    if (!jump.hidden) jumpMonth.focus();
  });
  jumpYear.addEventListener("input", limitJumpMonths);
  jump.addEventListener("submit", event => {
    event.preventDefault();
    const target = new Date(focusedDay);
    target.setUTCFullYear(jumpYear.valueAsNumber, Number(jumpMonth.value), 1);
    setJumpOpen(false);
    position();
    viewDay(target, true);
  });
  window.addEventListener("resize", position);
  window.addEventListener("scroll", position, { passive: true });

  return function syncCalendar() {
    trigger.disabled = input.disabled;
    if (!input.value || !input.max || (selected === input.value && +maximum === +toDate(input.max))) return;
    selected = input.value;
    maximum = toDate(input.max);
    const date = toDate(selected);
    label.textContent = shortDate.format(date);
    trigger.setAttribute("aria-label", `Choose report date, ${fullDate.format(date)}`);
    if (!panel.matches(":popover-open")) return;
    const restoreFocus = body.contains(document.activeElement);
    const bounded = clamp(focusedDay);
    if (+bounded !== +focusedDay) viewedMonth = firstOfMonth(bounded);
    focusedDay = bounded;
    renderGrid();
    if (restoreFocus) setGridFocus(focusedDay);
  };
}
