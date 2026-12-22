# Leader-worker architecture

This page shows how a Claude Code session on this PC plans work in leader mode and hands every file, shell and web action to lane workers. State as of 22 Dec 2026 (IST).

```mermaid
flowchart TD
    owner(["Owner"]) -->|"message"| session["Claude Code session<br/>(Desktop or VS Code)"]
    session --> triage{"leader-triage hook<br/>first prompt, [leader] or [direct] tag,<br/>8th file, shell or web call in one turn"}
    triage -->|"direct"| direct["Direct mode<br/>every tool; skills work"]
    triage -->|"leader"| leader["Leader mode<br/>plans, delegates, reports"]
    leader --> guard{{"leader-guard + leader-roster<br/>checks every tool call"}}
    guard -->|"allowed"| own["Leader's own tools<br/>Read, Write, Edit, Grep, Glob on plans, run files and memory notes<br/>WebSearch, WebFetch, SendMessage, AskUserQuestion"]
    guard -->|"refused"| refused["Skill, Bash, Task, Workflow,<br/>NotebookEdit, Artifact, other paths"]
    guard -->|"PowerShell: dsworker only"| split{"split check<br/>brief of 3000+ characters, 5+ web addresses<br/>or target over 20 min: sent back once"}
    guard -->|"Agent: claude-worker only,<br/>after a [claude] message or 2 failed lanes"| cw["claude-worker<br/>Sonnet or Haiku"]
    split --> launcher["dsworker launcher<br/>(PowerShell shim, dsworker.mjs)"]
    launcher --> gate{"lane slot gate<br/>1 GB RAM kept free, 330 MB per new lane,<br/>commit guard at 95%, first come first served,<br/>high priority first"}
    gate -.->|"high-priority lane short of RAM"| room["room-maker<br/>alarm, then closes programs"]
    gate --> worker["claude -p lane worker<br/>explorer, librarian, worker,<br/>debugger, refactorer, code-reviewer"]
    worker --- soft["soft-limit hook<br/>told at 80% of target, one extension, then handover;<br/>stopped after 15 min without progress or at 180 min"]
    worker -->|"model calls"| router["router on port 3457<br/>40 requests a minute, 18 in flight"]
    router -->|"normal"| primary[("primary slot<br/>OpenCode Go model")]
    router -->|"after probes and a control check"| crisis[("crisis slot<br/>DeepSeek V4.1 Flash, max effort")]
    router -->|"lane web search"| search["Parallel, then Firecrawl"]
    cw --> claudeapi[("Claude API")]
    router -.->|"never"| claudeapi
    worker --> files["lane files<br/>leader-runs/date/lane/slug: brief, progress, summary, reply"]
    files -->|"background-task notice"| leader
    leader -->|"answer, or the AskUserQuestion box"| owner
    watcher["session watcher<br/>(every 5 min)"] --> actions["actions.json"]
    actions --> manager["session-manager scheduled task<br/>resumes stuck sessions"]
    manager -->|"send_message"| session
    oc["OpenCode and Pi leaders"] -->|"their own worker plugin"| primary
```

## Parts

| Part | Job |
|---|---|
| leader-triage | Puts each session in leader or direct mode. `[direct]` and `[leader]` at the start of a message switch it. |
| leader-guard and leader-roster | Decide which tool calls a leader may make itself. Everything else goes to a lane worker. |
| Split check | Sends a large worker brief back once, so each worker returns in about 20 minutes. |
| dsworker launcher | Starts one `claude -p` worker per lane, and writes its brief, progress and reply files. |
| Lane slot gate | Starts lanes only while enough RAM and commit memory are free. High-priority lanes go first. |
| Room-maker | Frees RAM for high-priority lanes after an alarm the owner can answer. |
| Router | Sends every lane's model calls to the primary or crisis slot on OpenCode Go, paces them, and answers lane web searches. A lane never reaches Claude. |
| claude-worker | The one Claude subagent. It starts only after a `[claude]` message or two failed lanes. |
| Session watcher and session manager | Find sessions that stopped mid-task, and resume them. |
