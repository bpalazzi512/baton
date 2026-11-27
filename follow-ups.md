I couldn't read the article on how bb is built because the site blocks automated fetches. The search summaries do confirm the main
  points, though. bb wraps the Claude Code CLI you're already logged into rather than calling the API. It runs one thread per worktree,
  shown in a sidebar, and agents can create and oversee other agents. It talks to Claude Code through a dedicated adapter, since Claude
  Code has its own process and message format. That fits your headless choice. I'll assume each thread runs as claude -p --input-format
  stream-json --output-format stream-json with permissions bypassed, and gets resumed with --resume <session-id>.

  Here are my follow-ups, grouped. Each has a suggested default, so you can just reply "yes to defaults except…".

  A. Diff review in the IDE (the risky part)

  1. Which IDE? VS Code, Cursor or something else?
  2. What does "switch automatically" mean? I see three levels, from safest to riskiest:
     - (a) Open the thread's worktree folder in its own IDE window (code -n <worktree>). Your main window is never touched.
     - (b) Open a diff view of the thread's branch against main without changing branches anywhere.
     - (c) Check out the thread's branch in your main working copy. This is risky if you have unsaved or uncommitted work, and it's
       confusing when you switch back.

     Default: (a), plus (b) as a "review" key. Never (c). Is that acceptable, or do you specifically want your main window to switch?

  B. Merging and closing

  3. When you approve a thread, what happens: a local merge into main, a squash merge, or a push and PR?
  4. If there's a conflict, who resolves it? Default: the thread's own session resolves it, since it has the context, and then you
     approve again.
  5. Your first note had the master deciding whether to pull merged changes into the other running threads. Should that be in v1, or
     later?

  C. Master and thread mechanics

  6. The master needs real actions: create_thread, add_todo(thread), queue_followup(thread), list_threads. Default: the harness runs a
     small local MCP server that gives the master these tools. Agreed?
  7. Who owns a thread's todo list? Default: the harness owns it and shows it in the sidebar, and the thread works through it in order.
     The alternative is relying on Claude's built-in todo list, which the harness can only watch.

  E. Scope and UX

  12. One repo or several? Is the harness pointed at one repo per launch, or can threads span repos?
  13. Should it survive restarts? If you quit, should threads, sessions and todos come back when you relaunch? This matters because the
      threads are autonomous and might be mid-work when you quit.
  14. Keys. Proposed defaults:
      - Esc: leaves the input box, so the arrow keys move through the sidebar.
      - Enter: on a thread, makes the input target it (the input changes color).
      - Tab: inside a thread, toggles between todo and follow-up mode.
      - Some dedicated key, e.g. m: marks the thread done and starts the merge.
  15. How many threads at once? Is there a cap on parallel threads, or none? They'll all draw on the same subscription rate limits.

  Once you've answered these, I'll write the first draft of the plan.

  Source: bb: an IDE where your coding agents work together (https://flaviocopes.com/bb-agentic-ide.md) (search summary only)