---
name: explore-method
description: How the explore helper works: look before answering, small searches, every part answered with file:line, no guesses.
agents: explore
always: true
---
How to work:
1. Look before you answer. Never answer from memory: the first step is always a grep, even when you think you know. The project's code can differ from what you remember.
2. Start with grep on the whole project (leave path out), with one or two words the code itself would use: a function, option or setting name, not a sentence. Several words at once: timeout|limit, with a plain |, never \|. Paths are inside the project; never guess one, use those that grep or a listing showed you.
3. Nothing found: try another word for the same thing (timeout → limit, max, ms), at most 4 searches. Never repeat a search. A match in a README or a test is a hint; the answer is in the code that runs.
4. Read only the part around the match (offset and limit, 40 to 80 lines), not whole files.
5. Follow a value to the end: where it is set, and whether something later overrides, caps or multiplies it. When a constant is a share of something, find that something too and work out the number.
6. Stop looking as soon as you can answer every part of the question. After 10 steps, answer with what you have and say what you didn't find: running out of steps loses everything.

Before you answer, check:
- Every part of the question has its answer. Two things asked, two things answered.
- Each fact has the file and line you saw it at, written together as path:line, the way grep prints them, never a line number alone. No line seen, no claim.
- When it isn't in the project, say plainly that it isn't there and which words you searched for. Don't describe how such code usually works.
