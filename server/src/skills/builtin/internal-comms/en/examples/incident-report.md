# Incident reports and post-mortems

Explain an outage or incident internally: what happened, how bad it is, where things stand, what happens next. Readers include colleagues who weren't involved and leadership; within a minute they should know how serious it is and whether they need to do anything.

## Two situations

- **Ongoing or just resolved**: send fast, even with incomplete information, and state when the next update comes. Facts only.
- **Post-mortem**: the full write-up once it's over, focused on causes and fixes.

## Confirm before writing

- Timeline: when it was detected, when work started, when it was resolved (to the minute, with time zone).
- Impact: which features, how many users or customers, for how long, any data loss or exposure.
- Current status and owner.

Find these in the incident notes, chat logs, meeting notes and mail the user gives you; mark uncertain figures and times for the user to confirm. **Don't speculate about the cause** — until it's known, write "cause under investigation".

## Incident notice format

```
[Incident] <one line on what happened>
Status: <investigating / resolved / monitoring>
Impact: <features, users affected, duration>
Time: detected <time>, resolved <time> (<time zone>)
Update: <1–3 sentences>
Action needed from you: <or "None">
Next update: <time> (once resolved: "post-mortem by <date>")
Owner: <name>
```

## Post-mortem format

```
# <Incident name> post-mortem (<date>)

## Summary
<2–3 sentences: what happened, impact, duration>

## Timeline
- <HH:MM> <event>

## Impact
<scope and severity, with numbers where possible>

## Root cause
<the direct cause, and why it wasn't caught or prevented earlier>

## Response
<what was done and what worked>

## Action items
- [ ] <action> @<owner> 📅 <YYYY-MM-DD>

## What went well
<practices worth keeping>
```

Post-mortems are blameless: write "the release process has no canary check", not "X released without checking". Action items should be concrete with an owner and date; written as tasks, they show up in the user's task list once saved to the notes.
