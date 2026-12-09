# Example skills

Three kinds of skill, as models for structure and wording.

## 1. Text only: meeting notes

Just a SKILL.md, saved with note_create as `Skills/meeting-notes/SKILL.md`.

````markdown
---
name: meeting-notes
description: Turns a meeting transcript, chat log or rough notes into meeting notes in the team format (decisions, action items, owners, due dates). Use when the user says "write up the meeting", "notes from that call", "summarise the meeting", or pastes a meeting transcript. Not for scheduling meetings or checking the calendar.
---

# Meeting notes

## Confirm first
- Meeting name and date: if not given, use calendar_agenda to find the meeting that day whose time matches; if none, ask.
- Attendees: names that appear in the transcript; mark uncertain ones "(to confirm)" rather than guessing.

## Format

```
# <Meeting name> (<YYYY-MM-DD>)

Attendees: <names, comma separated>

## Decisions
- <one line each, only what was agreed>

## Action items
- [ ] <task> @<owner> 📅 <YYYY-MM-DD>

## Open questions
- <unresolved, for next time>
```

- Decisions list only what was agreed, not the discussion: readers want to know what was decided.
- Every action item needs an owner; leave the date off when none was said rather than inventing one.
- Save as a note with note_create `Meetings/<YYYY-MM-DD> <Meeting name>.md` and give the user the link.
````

Points: the description says "Not for …" so calendar questions don't load it; the format is a complete template; rules come with their reasons.

## 2. Referencing the knowledge base: customer quotes

Pricing rules and the price list change often, so they stay in the notes; the skill says only how to work, and references them with `[[links]]`.

````markdown
---
name: quote
description: Prepares customer quotes (Excel or PDF): prices from the price list, discount rules, the company template. Use when the user says "quote", "pricing for", "how much would X cost" or asks for a quotation for a customer.
---

# Quotes

When loaded, the [[Pricing rules]] page is attached, and [[price-list.xlsx]] and [[quote-template.xlsx]] are copied to `skills/quote/refs/` in the sandbox.

1. Read `skills/quote/refs/price-list.xlsx` with pandas and look up unit prices for the requested models and quantities. List any model not in the price list and ask; never estimate a price.
2. Apply the discount tiers from the Pricing rules page; when rules conflict, follow the page and tell the user.
3. Load the xlsx skill first and fill `open_workbook("skills/quote/refs/quote-template.xlsx")`; use formulas for amounts, not fixed values, so the customer can change quantities.
4. Save as `output/quote-<customer>-<YYYYMMDD>.xlsx`.
````

Points: the price list and rules live in the notes once, so updates apply automatically; skills can build on other skills ("load the xlsx skill first").

## 3. With a script: invoice summary

Fixed parsing and totalling logic goes into a script, so results are the same every time. Write it in the sandbox, package it with `skill_check.py pack`, and have the user upload the zip.

```
invoice-summary/
├── SKILL.md
└── scripts/
    └── summarize.py     # reads the PDF invoices in input/, writes output/invoices.xlsx
```

````markdown
---
name: invoice-summary
description: Summarises a batch of PDF invoices into Excel (date, supplier, net amount, tax, invoice number) and flags duplicates and unusual amounts. Use when the user sends several invoices or says "summarise invoices", "expense claim", "check these invoices".
---

# Invoice summary

1. Run `python3 skills/invoice-summary/scripts/summarize.py input/*.pdf`. The script:
   - extracts each invoice's text with PyMuPDF and finds date, supplier, amounts and invoice number by their labels;
   - writes `output/invoices.xlsx` (one row per invoice, with a formula total in the last row);
   - prints fields it could not extract and duplicate invoice numbers.
2. For failed extractions, render that page to an image with PyMuPDF, read it yourself and fill in the row.
3. In the reply, give the count, the total and any duplicates or anomalies.
````

Points: the script pins down code that would otherwise be rewritten every time; SKILL.md says only how to call it, where the output goes and what to do when it fails.
