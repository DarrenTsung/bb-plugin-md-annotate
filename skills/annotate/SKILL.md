---
name: annotate
description: Work through markdown annotations (comments and questions queued on documents linked to this thread). Use when the user asks you to address annotations, comments, review feedback, or questions on a markdown document.
---

# Working through MD Annotate annotations

Documents annotated with MD Annotate carry inline comments and questions on
selected text. When linked to this thread, they queue here for you to answer
**one at a time**.

## The flow

1. `annotations_status` — list pending annotations (id, quote, kind, age).
2. `annotations_next` — take the next one. It marks it in-progress and prints
   the file, the selected text with `<selected>` tags around the surrounding
   lines, and the comment thread. It refuses to advance while another
   annotation is in progress — reply, resolve, or `annotations_end` it first.
3. `annotations_reply` — put your **full answer** here
   (`annotationId`, `text`, and `resolve: true` when fully addressed). The
   user reads your reply in the annotation UI, not in this chat — do not
   repeat it as chat prose.
4. `annotations_resolve` — close an annotation after replying.

## Rules

- **Questions are answer-only.** Never edit the document for a question —
  answer in the `annotations_reply` call.
- **Comments may warrant an edit.** For a comment you may edit the document
  to address it, and say what you changed in the reply.
- **Don't answer stale context.** If `annotations_reply` is blocked because
  the user added a new comment since you last read the annotation, re-read
  with `annotations_show` and address the latest comments before retrying.
- **One at a time.** Take the next annotation only after the current one is
  replied or resolved. `annotations_show <id>` reprints an annotation at any
  time without changing its state.

## Document review

A document review is one request. Its first line is the whole line below, with
the document path in place of PATH. It is not a ping, and the one-at-a-time
queue does not apply. Match that whole first line, including the path and the
closing period. A shorter prefix such as `Review annotations on ` is not this
request.

    Review annotations on `PATH`.

For that request:

- Answer only the reply ids. Use `annotations_show` and `annotations_reply`.
  Do not call `annotations_next`, `annotations_start`, or `annotations_resolve`.
  Do not mark an annotation in progress. Other documents linked to this thread
  stay on the normal queue.
- Read each reply id before replying. Skip a reply id whose latest comment is
  already the agent's. Answer a newer user comment.
- Put the full answer in `annotations_reply` and pass `resolve: false`. Leave
  the annotation open.
- You may call `annotations_show` on a do-not-reply id only to read the user's
  wording. Do not reply to those ids.
- Questions stay answer-only: do not edit the document. A comment may still be
  addressed by an edit; say what you changed in the reply.
- End with exactly one chat message, in the language of the user comments on
  this thread's open annotations of this document, including the do-not-reply
  ids. If there are no such user comments, write that message in English.
  Do not repeat each reply in the chat.

Any other request still goes one at a time. Outside a document review, pass
`resolve: true` when the comment is fully addressed.

## CLI (for scripts and shells)

The same operations exist as `bb annotate` (from a thread context, or with
`--thread <threadId>`): `next`, `status`, `show <id>`, `reply <id> "text"
[--resolve]`, `resolve <id>`, `start <id>`, `end <id>`.
