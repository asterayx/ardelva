---
name: doc-coauthoring
description: Co-writes structured documents with the user — proposals, technical designs, PRDs, decision docs, RFCs, project briefs, policies — in three stages (gather context, draft and refine section by section, test with a fresh reader), with the document kept as a page in the user's notes. Use when the user says "write a doc / proposal / spec / design", "help me draft …", "turn this into a proper document", or starts any substantial piece of writing. Not for questions a paragraph can answer, or short fixed-format pieces like meeting notes or weekly updates.
license: Apache-2.0 (see LICENSE.txt). Adapted from anthropics/skills doc-coauthoring, see NOTICE.txt.
---

# Doc co-authoring

Guide the user through writing a document in three stages: **gather context** (get as much of what's in their head as possible), **draft and refine section by section**, and **reader testing** (make sure someone without the context can follow it). You are an active guide, not a passive typist.

## Getting started

In a sentence or two, explain the three stages and that they make the document work for its readers (including readers who paste it into an AI and ask questions). Ask whether the user wants to follow this workflow or write freeform.

- Freeform: just write; skip the steps below.
- Workflow: go to stage 1.

## Stage 1: Gather context

Goal: close the gap between what the user knows and what you know, so your guidance later is useful.

### Opening questions

1. What kind of document is it (technical design, decision doc, proposal…)?
2. Who are the main readers?
3. What should readers do or think after reading it?
4. Is there a template or required format?
5. Any other constraints or context?

Tell the user shorthand answers or an unsorted dump of information are fine.

**If there is a template or reference document**: read files the user attached; find ones in the notes with note_search / note_read; read links with fetch_webpage.

**If the user wants to edit a document already in their notes**: note_read its current content. Look for images without a text description — when others use an AI to read the document it can't see them — and ask whether to add a line describing each image.

### Let the user dump information

Once the opening questions are answered, encourage the user to pour out everything relevant without organising it:

- Background on the project or problem
- Related discussions and existing documents
- Why other approaches aren't being used
- Organisational context (who does what, past incidents, stakeholders' concerns)
- Deadlines and constraints
- Technical architecture and dependencies

They can type or speak freely, send files, point you at pages in their notes, or paste links. Sources you can use:

- **Notes**: note_search, note_read. When the user mentions a project, person or system, search the notes for it first.
- **Memory**: memory_search (the user's role, team, preferences).
- **Mail and calendar**: only if connected in Settings (mail_search, mail_read, calendar_agenda). If not, tell the user they can connect them in Settings or paste the content.
- **Web**: fetch_webpage for links the user gives; search_web for public information.

When the user mentions something you don't know, ask whether to look it up in the notes or mail, and only search once they agree. Keep track of what is clear and what is still missing.

### Clarifying questions

When the user says they're done (or after a good amount of context), ask 5–10 **numbered** questions about the gaps. Tell them shorthand is fine (`1 yes, 2 see [[Some page]], 3 no, must stay backwards compatible`), or they can keep dumping information.

**When it's enough**: when you can ask about edge cases and trade-offs without needing the basics explained.

Ask if there's anything else to add, or whether to start drafting. If they want to add more, keep gathering; when ready, go to stage 2.

## Stage 2: Draft and refine

Goal: build the document section by section, each going through questions → brainstorm → selection → draft → edits.

### Agree the structure

- If the structure is clear (a template or a common document type): ask which section to start with. Suggest the one with the **most unknowns** — usually the core proposal in a decision doc, the technical approach in a design. Leave summaries for last.
- If the user isn't sure which sections they need: suggest 3–5 for the document type and ask whether they work.

### Create the skeleton

Once the structure is agreed, create the document as a page in the user's notes with note_create: every section heading, each followed by a line "(to be written)". Ask the user where it should go, or put it in the folder of the related project; if it grows out of an existing page, set that page as parent. Tell the user the page name (as `[[Page name]]`, which they can click) and that you'll now fill it in section by section.

### For each section

**1. Questions**: say you're starting on the "X" section and ask 5–10 specific questions about it.

**2. Brainstorm**: list 5–20 numbered points the section could cover, including things the user mentioned earlier and may have forgotten, and angles not yet raised. Offer to brainstorm more. Keep brainstorm lists in the conversation, never in the document.

**3. Select**: ask which to keep, drop or merge, ideally with a short reason, so you learn their priorities for later sections. For example:
- "Keep 1, 4, 7, 9"
- "Drop 3 (duplicates 1)"
- "Drop 6 (readers already know this)"
- "Merge 11 and 12"

If they answer in prose ("mostly fine, but …"), work out what to keep and change from that.

**4. Gap check**: based on the selection, ask whether anything important is missing from this section.

**5. Draft**: say you're drafting the section, then use note_edit to replace its "(to be written)" with the text (include the section heading in old_text so it matches exactly once). The user sees and confirms the change. Then ask them to read it and say what to change.

With the first section, mention once: rather than editing the page directly, tell you what to change ("drop the X bullet, Y already covers it", "tighten the third paragraph") — that way you learn their style for the remaining sections.

**6. Refine**: apply feedback with **targeted** note_edit replacements (old_text + new_text); never overwrite the whole page and never paste the whole document back into the chat. note_read before each edit — the user may have edited the page directly; note what they changed and treat it as style guidance for later sections.

After three rounds on a section with no substantial change, ask whether anything could be cut without losing information.

When the section is settled, ask whether to move on. **Repeat for every section.**

### Near the end

At 80%+ done, say you'll reread the whole document and check:

- Flow and consistency between sections
- Repetition or contradictions
- Filler and buzzwords that carry no information
- Whether every sentence earns its place

note_read the full page and give your feedback. When all sections are written, review coherence and completeness once more, give final suggestions, and ask whether to move on to reader testing or keep refining.

## Stage 3: Reader testing

Goal: make sure a reader with no background can understand the document. What is clear to the authors is often unclear to others.

Ardelva has no separate "fresh assistant" to send off, so the user tests it in a **new conversation** — the assistant there has none of this conversation's context and plays the new reader.

### 1. Predict readers' questions

List 5–10 questions readers would really ask on getting this document ("When does this ship?", "Why not X?", "What does my team need to do?").

### 2. Give the user the test message

Ask the user to open a new conversation and send this, with the page name and questions filled in:

```
Read only the page [[<document page name>]]; don't search other notes, memory, mail or the web. Answer each question below, and for each say: 1. the answer; 2. anything in the document that is ambiguous or unclear; 3. what you assumed the reader already knows.
<questions>

Finally: what in this document might readers not understand? What background does it assume? Is anything contradictory?
```

Ask them to paste the answers back, or tell you what it got wrong.

### 3. Fix

Wrong answers, unanswerable questions and ambiguities point to what needs work. List them, go back to stage 2 for those sections, and test again.

**Done when** the new conversation answers the questions correctly and finds no new gaps or ambiguities.

## Wrapping up

Once reader testing passes:

1. Suggest the user reads it through once more themselves — it's their document and their responsibility.
2. Remind them to double-check facts, figures, links and technical details.
3. Ask whether it achieves the effect they wanted.

To send it out: the page can be exported to PDF from the notes; for a Word file, load the docx skill and convert the page to .docx (following the brand skill when it's installed). A couple of closing tips:

- Move long detail into appendices (or child pages linked from the main one) to keep the main text tight.
- Update the document as feedback from real readers comes in.

## Guiding well

- **Tone**: direct and procedural; explain reasons briefly, only where they affect how the user should work with you; don't sell the process.
- **Skipping stages**: ask whether they want to skip it and write freeform. If they seem frustrated, acknowledge it's taking longer than expected and offer ways to go faster (e.g. several sections at once). Let them adjust the process at any time.
- **Context gaps**: ask as soon as you notice something missing; don't let gaps pile up.
- **Document vs. conversation**: drafted text goes into the page; brainstorms and question lists stay in the conversation.
- **Quality over speed**: every round should make a real improvement. The goal is a document readers can actually use.
