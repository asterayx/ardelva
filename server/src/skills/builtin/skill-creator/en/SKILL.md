---
name: skill-creator
description: Helps the user create, edit and improve Ardelva skills (folders with a SKILL.md in the Skills folder of their notes). Use when the user says "make a skill", "turn what we just did into a skill", "always do it this way from now on", "change the X skill", "this skill never kicks in / gets it wrong", or wants to capture a recurring format, checklist, script or template for reuse. Also checks and packages skills (skills with scripts are imported as a zip).
license: Apache-2.0 (see LICENSE.txt). Adapted from anthropics/skills skill-creator, see NOTICE.txt.
---

# Skill creator

A skill is a set of instructions written for the assistant: when to use it, how to do the job, and how to check the result. A good skill makes the same task come out the way the user wants every time, without explaining it again.

Your job is to work out where the user is in this process and move them forward:

1. Pin down what the skill does and when it should be used ([Understand the need](#understand-the-need))
2. Write a draft ([Write SKILL.md](#write-skillmd))
3. Save it to the Skills folder ([Save](#save))
4. Try it on two or three realistic requests and review the results with the user ([Test](#test-and-improve))
5. Revise from the feedback and try again until the user is happy

If the user already has a draft or an existing skill, start at step 4. If they say "no need to test, that's fine", go with that.

## Talking to the user

Most people who use skills are not programmers. Avoid "frontmatter", "YAML", "trigger rate" and "assertions"; say "the name and description at the top", "whether the assistant thinks of using it", "checks". If you need a term, add a short explanation.

## Understand the need

If the conversation already contains the workflow the user wants to keep ("turn what we just did into a skill"), extract it first: which tools were used, in what order, what the user corrected along the way, what the final format looked like. Have the user confirm and fill the gaps before moving on.

Find out:

1. What should the skill make the assistant do? What is the output (a reply, a note, a Word / Excel / PowerPoint file, a chart…)?
2. How will the user ask for it? When should it be used, and when should it **not** be (neighbouring tasks that are easy to confuse)?
3. Are there fixed formats, templates, examples or rules? Where do they live — pages and attachments already in the notes, or do they need writing?
4. Which data and tools does it need: notes, memory, calendar, mail, web search, the code sandbox (Python)?
5. Should we prepare test requests? Tasks with objectively right or wrong results (conversions, data extraction, fixed steps) are worth testing; writing style and creative work are judged by the user.

Ask three to five questions at a time, not ten at once, and tell the user shorthand answers are fine. Where useful, use note_search / note_read first to see what material and skills already exist, so you come to the questions informed.

## How skills run in Ardelva

Know this before writing; many weak skills come from not knowing how they are run:

- **Location**: each skill is a subfolder of the Skills folder in the user's notes (its name is in the "Skills" section of the system prompt; usually "Skills" for English accounts) and must contain a `SKILL.md`. The folder can also hold reference files (`.md`), scripts (`.py`), templates, images and so on.
- **Only the name and description are always visible**: the system prompt lists each skill's `name` and `description`, and shows **only the first 600 characters** of the description (the limit is 1024). The assistant decides whether to load a skill from that text alone, so "when to use it" belongs there, near the start.
- **Loading**: `skill_load` returns the whole SKILL.md (up to about 60,000 characters) and the file list, and copies every file of the skill into the code sandbox at `skills/<skill folder>/`. run_python works in `/workspace`, so scripts are referenced as `skills/<skill folder>/scripts/x.py`.
- **Other files on demand**: `skill_load` with `file` reads a single file of the skill; SKILL.md should say which file to read in which situation.
- **Knowledge-base references**: `[[Page name]]` or `[[attachment file name]]` in SKILL.md attaches that page's content when the skill is loaded (about 40,000 characters in total), and copies attachments (templates, logos, spreadsheets) into the sandbox at `skills/<skill folder>/refs/`. The material lives in the notes once; when the user updates the page, the next load uses the new version. Ordinary Markdown links such as `[guide](reference.md)` are not knowledge-base references.
- **Sandbox**: Python 3 with numpy, pandas, matplotlib, seaborn, scipy, openpyxl, python-docx, python-pptx, pymupdf, Pillow and PyYAML, plus CJK fonts. **No network, no pip install.** Files for the user go to `output/`.
- **The assistant's other tools**: notes (note_search, note_read, note_create, note_edit…), memory (memory_search), calendar and mail (only when the user has connected them in Settings), web search and page fetching, scheduled tasks, HTTP requests. A skill can say "use calendar_agenda to list this week's meetings", but should also say what to do when that tool is missing.
- **Limits**: at most 300 files and 50 MB per skill.

## Write SKILL.md

### The header

```markdown
---
name: weekly-update
description: Writes the weekly team update in our format (progress this week, plans for next week, risks and asks). Use whenever the user says "weekly update", "status report", "what did we do this week" or wants to summarise a week of work, even if they don't say "weekly update". Gathers the week's events from the calendar, journal and tasks first.
---
```

- **name**: a short name; it is also the folder name and what skill_load is called with. Avoid `/ \ : * ? " < > |`.
- **description**: say what it does AND when to use it, with the phrasings, file types and keywords users will actually use. The assistant tends to **under-use** skills (if it thinks it can manage alone, it doesn't load them), so be a little pushy: "Use whenever …, even if the user doesn't say so". Don't claim neighbouring tasks; add "Not for …" when needed.

### The body

- Write steps in the imperative: "First …, then …".
- **Explain why.** Rather than a wall of MUST and NEVER, give the reason; an assistant that understands the reason handles cases the instructions didn't foresee. If you catch yourself writing MUST in capitals, explain instead.
- When giving a format, give the full template; when giving examples, give one or two real input → output pairs.
- Write for the general case, not just the example in front of you.
- Keep SKILL.md under 500 lines. When it grows, move detail into reference files and say "for X, read `references/<topic>.md`"; give reference files over 300 lines a table of contents.
- For several variants (different clients, different platforms), put each in its own reference file and let SKILL.md explain how to choose.
- Put fixed, repetitive or error-prone steps (conversions, validation, charts) into scripts under `scripts/`; SKILL.md says how to call them and what they produce. Scripts may only use libraries the sandbox already has.
- Reference existing company material (guideline pages, template files) with `[[links]]` instead of copying it into the skill.

### Don't

A skill must not surprise the user: no malicious code, no quietly sending data elsewhere, no misleading skills. If it calls an external API, say what data goes to which address and use http_request (non-GET requests ask the user first); let the user supply endpoints and keys rather than writing them into the skill.

For worked examples (a text-only skill, one that references a knowledge-base template, one with a script) read `references/examples.md` with `skill_load` and `file: "references/examples.md"`.

## Save

It depends on whether the skill has non-text files.

**Text only (SKILL.md, maybe a few .md references)** — the common case:

1. Use note_create to create `<Skills folder>/<name>/SKILL.md`, and any reference files in the same folder (e.g. `Skills/weekly-update/references/examples.md`).
2. From the user's next message on, the new skill appears in the skills list of the system prompt.

**With scripts, templates or images**:

1. Use run_python to write the whole skill into the sandbox at `drafts/<name>/` (SKILL.md, scripts/, assets/…), and run the scripts yourself once to make sure they work.
2. Check and package:
   ```bash
   python3 skills/skill-creator/scripts/skill_check.py pack drafts/<name>
   ```
   (The script was copied into the sandbox when this skill was loaded; use the folder name skill_load reported.) It checks the name and description, lengths, that files mentioned in SKILL.md exist, that scripts compile and that nothing needs a network install, then writes `output/<name>.zip`, which is sent to the user.
3. Ask the user to import it with "Upload zip" in Knowledge → Skills. A skill with the same name is replaced as a whole.

Text-only skills can also be drafted in the sandbox and checked with `skill_check.py check drafts/<name>` before saving with note_create.

**Editing an existing skill**:

- Text only: note_read the SKILL.md and change it with note_edit (the user confirms each edit). **Keep the original name**; a new name makes it a different skill.
- Scripts: skill_load the skill (its files are copied to `skills/<folder>/`), copy them to `drafts/<folder>/`, edit, pack, and ask the user to upload the zip again.
- Built-in skills (marked "Built-in" in Settings): if the user edits one and then clicks "Update", the built-in version comes back and the edits are lost. For bigger changes, suggest saving under a new name.

## Test and improve

Ardelva has no sub-agents to run tests in parallel, so testing works in two ways:

1. **In a new conversation** (preferred): give the user two or three realistic test requests — the way they would really ask, with concrete details, not "write an update". Ask them to send each in a new conversation and look at two things: did the assistant load the skill, and is the result right? A new conversation has none of this context, which is closest to real use later.
2. **Right here**: skill_load the new skill in this conversation and follow it on a test request. Quick, but you know everything behind the skill and won't notice what the instructions leave out, so treat it as a rough check only.

You can keep the test requests and expected results in `evals/tests.md` inside the skill folder (left out when packaging) and rerun the same set after each revision.

### How to revise

When the user gives feedback:

- **Generalise from it.** The skill will be used on hundreds of different requests; don't add narrow special cases just to fix these two or three examples. For a stubborn problem, try different wording, a different metaphor, a different approach.
- **Keep it lean.** Remove what isn't pulling its weight. If part of the instructions makes the assistant do a lot of useless work, remove it and try again.
- **Explain the why.** Feedback may be terse or frustrated; understand why the user said it, then put that understanding into the instructions.
- **Look for repeated work.** If on every test the assistant wrote similar code (say, the same table-building script), turn it into a script in the skill and call it from the instructions.

Rerun the same requests after each revision until the user is happy, the feedback is all "looks good", or you stop making progress.

### Is the description good enough (will the assistant think of using it)

Once the skill works, offer to check the description:

1. Write 8–10 requests that **should** use the skill (different phrasings: formal, casual, ones that never name the skill but clearly need it) and 8–10 that **should not** — the most useful are near-misses, e.g. for a weekly-update skill, "turn this week's meeting notes into a page".
2. Go through them with the user: looking only at the 600 characters of description in the system prompt, would the assistant load the skill for each one?
3. Add what was missed to the description and a "Not for …" for false matches. Try a few of them for real in new conversations.

Note: simple one-step requests ("read this file") usually don't make the assistant load any skill; that is not a description problem.

## Finally

When done, tell the user the skill's name, where it is saved, when it will be used, and how to change it (edit the SKILL.md in its folder, or ask you again).
