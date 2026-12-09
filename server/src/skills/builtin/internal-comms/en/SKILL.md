---
name: internal-comms
description: Writes internal communications of every kind — team weekly updates / 3P updates (progress, plans, problems), status reports for leadership, project updates, company newsletters, FAQs, incident reports and post-mortems, internal announcements and notices. Use when the user says "write my weekly update", "status report for my manager", "send an all-hands note", "round up this week's questions", "write up the outage", even without naming a format. Gathers information from notes, journal, tasks, calendar and mail first.
license: Apache-2.0 (see LICENSE.txt). Adapted from anthropics/skills internal-comms, see NOTICE.txt.
---

# Internal comms

## Pick the type first

| Type | Format guide to read |
|---|---|
| Team weekly update, 3P update (progress / plans / problems), status report for leadership, project update | `examples/3p-updates.md` |
| Company newsletter, weekly or monthly company roundup, internal digest | `examples/company-newsletter.md` |
| FAQ, turning the questions people ask into answers | `examples/faq-answers.md` |
| Incident report, outage notice, post-mortem | `examples/incident-report.md` |
| Anything else (notices, announcements, invitations, policy changes…) | `examples/general-comms.md` |

Read that guide with skill_load and `file` (e.g. `file: "examples/3p-updates.md"`) and follow its format, tone and way of gathering information. If none fits, ask the user what format they want, or follow general-comms.

## The team's own format comes first

Every team has its habits. Before writing, use note_search to look for an internal comms guide in the notes ("internal comms guide", "weekly update template", "status report format") or earlier pieces of the same kind (last week's update, the previous newsletter):

- A guide or template exists: **follow it**; it takes precedence over the generic formats in `examples/`.
- Earlier pieces exist: match their structure, length and tone.
- Neither: use the format in `examples/`.

When the user corrects the format ("our updates go by project", "no emoji"), apply it, then offer to record it on an "Internal comms guide" page in their notes (create it with note_create if missing) so it's used next time.

## Gather information

Look things up yourself rather than making the user explain from scratch. Search by time range (a weekly update usually covers last week's progress and problems, and next week's plans):

- **Notes**: note_pages to find pages from the period (e.g. `type: Meeting` with `from: / to:` for meeting notes), note_search by project or team name, note_read for the relevant pages.
- **Journal**: what the user recorded each day of the period (note_pages with `type: Journal` and `from: / to:`, then note_read).
- **Tasks**: note_tasks with `done` for completed tasks (check the completion dates fall in the period), and without conditions for open tasks coming due — the first are progress, the second plans and risks.
- **Calendar**: calendar_agenda for important meetings in the period (reviews, launches, customer meetings) and what's coming up.
- **Mail**: if the user has connected mail, mail_search for important mail in the period (company-wide mail, announcements from leadership, threads with many replies).
- **Memory**: memory_search for the user's team, role and who they report to.

Where something isn't connected or turns up nothing, ask the user what to add. When the user gives you the content directly, your job is mostly to shape it into the format.

Mark anything uncertain (figures, dates, owners) for the user to confirm; never invent it.

## Finishing

- Keep to the type's length: a weekly update reads in 30–60 seconds; a newsletter can be skimmed in about one screen.
- Fit the destination: chat apps (Slack, Teams, Lark, DingTalk, WeCom) get simple Markdown (bold, lists), no tables; email can have short headings. Write emoji as characters (📣), not codes like `:megaphone:` that only Slack understands.
- Hand it over: give the text in the reply, ready to copy. If the user wants to keep it, save it with note_create (e.g. `Weekly updates/<YYYY-MM-DD>.md`); for a formal file, load the docx skill and make a Word document.
- When it goes to many people, remind the user to check figures and sensitive information (HR, finance, customer names) before sending.
