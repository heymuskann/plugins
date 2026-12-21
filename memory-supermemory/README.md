supermemory connects Kettu's pluggable memory system to the supermemory API (https://api.supermemory.ai) or a self-hosted supermemory server. Every coding agent you use in Kettu shares one memory, which supermemory searches by meaning and turns into a profile of what it has learned about you and each project.

Scope isolation:
Global memories live in the namespace you choose (kettu by default). Each project gets its own namespace, named from a hash of Kettu's cross-machine project key, so the same repository on another machine reaches the same memories and no local path is ever sent. Each Bot gets its own namespace the same way. Two projects never see each other's memories, even when their folders share a name.

Capabilities:
New sessions start with what supermemory learned from that layer's memories, followed by the newest entries. Project entries are saved with a short note naming the project, so supermemory learns them as facts about that project. Searching memories runs a semantic search. Lists come back in pages, most recently changed first, and entries can be created, edited and deleted. Documents another app saved in the same namespace show up in search results as read-only. An entry another machine saved moments ago stays read-only until supermemory has processed it. Kettu's secret scanning and approval gates stay in place.

Cost:
Each new or edited entry is processed right away so the next session can use it, which supermemory counts as one extra operation.

Quick setup:
1. Keep the default endpoint (https://api.supermemory.ai) or enter your self-hosted server's URL.
2. Enter your supermemory API key, which starts with sm_ and comes from https://console.supermemory.ai (required for the cloud, optional for a self-hosted server that doesn't ask for one).
3. Optionally change the namespace and the session context limit.
4. Click Test connection on the plugin page, then choose supermemory as your memory provider under Settings > Memory.
