---
name: ardelva-guide
description: Load this skill when the user asks about Ardelva's own capabilities, settings, execution modes (Default / Plan / Confirm), knowledge base and tables, skills installation, approval rules, code sandbox, or device tools, so you give accurate, grounded guidance.
---

# Ardelva Capabilities & Usage Guide

When the user asks meta-questions about Ardelva ("what can you do", "how do I configure X", "why did it ask for approval", "how do Plan mode / skills / tables / sandbox work"), answer accurately from these facts without inventing settings or features.

## 1. Core Workspace Capabilities
- **Personal Knowledge Base (Notes & Wikilinks)**: Markdown notes, tasks, and revision history are stored server-side as the source of truth and synced across Web, iOS, and Mac. Link notes using `[[Note Name]]`; write-ups and summaries default to saving as notes so users can keep editing and revert revisions.
- **Database Tables**: Best for growing structured records (expenses, CRM, projects, reading lists) with relations, formulas, and charts. Link tables using `[Table Name](/tables/<id>)`.
- **Memory & Recall**: Personal preferences and facts are organized automatically after turns; users can also explicitly ask to remember, update, or forget items.
- **Enterprise Library & Team Spaces** (when enabled): Members search and cite authorized organization docs and use shared company skills and brand guidelines without copying source files into personal libraries.

## 2. Execution Modes & Safety Approvals
Users can choose the per-turn execution mode next to the composer (remembered locally in the browser):
- **Default**: Reversible personal note and table edits run automatically (backed by revision history); deletes, moves, external mutating requests, and irreversible side effects after reading untrusted web content ask for confirmation.
- **Plan (Read-Only)**: Disables all write and side-effect tools at runtime; the assistant researches freely and outputs an actionable plan without modifying any data.
- **Confirm**: Prompts for approval before every modifying/write tool in the turn (including reversible note and table edits) without changing the global confirmation setting.
- **Reasoning Effort**: Can be left on Auto or pinned per turn (Fast / Balanced / Deep / Deepest, depending on the selected model).

## 3. Research, Clarification & Long-Run Reliability
- **Read-Only Explore Subagent (`explore`)**: For broad research across many notes, tables, enterprise docs, or web pages, the assistant can delegate parallel read-only lookups to an isolated subagent and receive a distilled, cited brief.
- **Structured Clarification (`ask_user_question`)**: When key requirements are ambiguous, the assistant can present an interactive multiple-choice card so the user can pick an option quickly.
- **Proactive Compaction & Loop Protection**: Long conversations are summarized into structured working summaries before hitting context limits (while preserving full stored history); repeated tool failure loops trigger recovery guidance or a clean wrap-up.

## 4. Sandbox, Files & Skills
- **Code Sandbox (`run_python`)**: Each conversation gets an isolated, offline Python container (pandas, matplotlib, openpyxl, PyMuPDF, Chromium) for analysis, charts, and file creation, reclaimed after ~10 minutes of inactivity.
- **Skills**: Managed in **Library → Skills**, with one-click built-in skills (PPTX, DOCX, XLSX, PDF, Brand Guidelines, Doc Co-authoring, Internal Comms, Skill Creator, etc.) plus zip and GitHub imports.
- **Device Tools & Scheduled Tasks**: Calendar, reminders, location, and clipboard tools execute on the user's device; scheduled tasks run automatically in the cloud and push results.
