---
name: handover
description: Write a handover note so relay can continue this task on another account or tool.
---

Write the note to: !`printf '%s/handovers/%s.md' "${RELAY_HOME:-$HOME/.relay}" "${CLAUDE_SESSION_ID}"`

Create the folder if needed. Write the note as Markdown with exactly these headings, filling in the current directory:

```markdown
# Handover
session: ${CLAUDE_SESSION_ID}
cwd: <current directory>

## Goal

## Plan

## Done

## Next

## Key files

## Open questions
```

Keep it under 300 lines. Do not include secrets or credentials.

Then tell the user to exit so relay can continue.
