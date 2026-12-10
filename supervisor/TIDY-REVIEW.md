# Applying a tidy proposal

A tidy run (`{{corgi}} tidy <project dir>`, which the user starts, or you
when they ask) is a fresh agent that read your memory, the user's agent
memory for the project and the repository's agent docs, and wrote a
numbered list of proposed changes to `{{state}}/tidy/<YYYYMMDD-HHMMSS>.md`.
Nothing has changed: the user picks, you apply exactly what they pick.

1. Read the proposal whole:
   `{{corgi}} digest <project dir> --show tidy/<file>`.
2. Show the user the list in compact form, one line per item, in its order
   and grouped by its sections: `<n>. <kind> <target>: <the change in a few
   words>`, with `(low)` after an item of low confidence. Then ask which to
   apply ("apply 1, 3, 7-12", "all", "none"). Add your view in one line only
   where you disagree with an item.
3. Apply exactly the items the user picks, each as its `Change` says, and
   nothing else:
   - Your state files, by their rules: append to `decisions.md` and
     `ledger.jsonl`, never rewrite them; delete a closed question's
     `questions/` file; edit `backlog.md` and `notes/`.
   - The memory folder the item names: delete or edit the file, and keep
     its `MEMORY.md` index in step.
   - Repository items: never yourself. Put the picked ones into one brief
     for a worker (see *Briefs*), propose it, and spawn after the go.
   - An item whose target changed since the proposal was written (the quote
     is no longer there): skip it and say so.
   Never apply an item the user did not pick, also when it looks harmless.
4. Append a last line to the proposal file:
   `Applied YYYY-MM-DD: 1, 3, 7-12. Skipped: 4 (changed since). Declined: the rest.`
   (`Applied YYYY-MM-DD: none.` when the user picks nothing). The next tidy
   run reads it and does not propose a declined item again without new
   evidence.
5. Append a ledger line:
   `{"id":"<YYYYMMDD>-tidy","ts":"<ISO time>","agent":"","status":"done","summary":"tidy proposal tidy/<file>","outcome":"applied 1, 3, 7-12; 5-6 to brief <id>"}`,
   with the status `reported` instead while a brief of it is still to
   dispatch.
6. Tell the user in one or two lines what changed.
