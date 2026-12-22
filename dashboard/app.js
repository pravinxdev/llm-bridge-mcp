const state = {
  overview: null,
  overviewSignature: "",
  messages: [],
  messagesSignature: "",
  view: "overview",
  taskFilter: "all",
  messageFilter: "all",
  search: "",
  selectedTaskId: null,
  selectedTask: null,
};

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? "").replace(/[&<>\"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c]));
const time = (value) => value ? new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—";
const dateTime = (value) => value ? new Date(value).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : "—";
const status = (value) => `<span class="status ${esc(value)}">${esc(value)}</span>`;
const empty = (text) => `<div class="empty">${esc(text)}</div>`;

function shell(title, subtitle, body, tools = "") {
  return `<div class="page-heading"><div><h2>${title}</h2><p>${subtitle}</p></div>${tools}</div>${body}`;
}

function panel(title, body, meta = "") {
  return `<section class="panel"><div class="panel-heading"><h3>${title}</h3><span class="muted">${meta}</span></div>${body}</section>`;
}

function renderAgents(agents) {
  if (!agents.length) return empty("No agents have registered with the bridge yet.");
  return `<div class="agent-grid">${agents.map((agent) => `<article class="card agent-card"><div class="agent-card-top"><div><div class="agent-name">${esc(agent.displayName)}</div><div class="agent-provider">${esc(agent.provider)} · ${esc(agent.role)}</div></div>${status(agent.status)}</div><div class="agent-caps">${esc(agent.capabilities.join(" · "))}</div><div class="agent-last-seen">Last seen ${dateTime(agent.lastSeenAt)}</div></article>`).join("")}</div>`;
}

function renderTaskRows(tasks) {
  if (!tasks.length) return empty("No matching tasks.");
  return tasks.map((task) => `<button class="task-row" data-task="${esc(task.taskId)}"><div><div class="task-title">${esc(task.taskId)}</div><div class="task-preview">${esc(task.prompt)}</div></div><div>${status(task.status)}<div class="row-meta">${esc(task.engine)} · ${esc(task.mode)}</div></div><div class="row-meta">${dateTime(task.updatedAt)}<br>${task.changedFiles} changed file(s)</div></button>`).join("");
}

function renderMessages(messages) {
  if (!messages.length) return empty("No messages match the current filter.");
  return messages.map((message) => `<article class="message-row"><div><div class="direction">${esc(message.fromAgentId)} → ${esc(message.toAgentId)}</div><div class="message-meta">${esc(message.kind)} · ${dateTime(message.createdAt)}</div></div><div><div class="task-title">${esc(message.subject)}</div><div class="message-content">${esc(message.content)}</div></div><div class="message-meta">${message.acknowledgedAt ? '<span class="status acknowledged">acknowledged</span>' : '<span class="status pending">pending</span>'}</div></article>`).join("");
}

function combinedActivity() {
  const tasks = (state.overview?.recentTasks ?? []).map((task) => ({ kind: "task", title: `${task.engine} task ${task.status}`, detail: task.prompt, at: task.updatedAt }));
  const messages = state.messages.map((message) => ({ kind: "message", title: `${message.fromAgentId} → ${message.toAgentId}: ${message.subject}`, detail: message.content, at: message.createdAt }));
  return [...tasks, ...messages].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 50);
}

function renderActivity() {
  const events = combinedActivity();
  if (!events.length) return empty("No activity yet.");
  return `<div class="panel"><div class="panel-heading"><h3>Recent events</h3><span class="muted">tasks and communications</span></div>${events.map((event) => `<article class="activity-row"><span class="activity-dot ${event.kind}"></span><div><div class="activity-title">${esc(event.title)}</div><div class="task-preview">${esc(event.detail)}</div></div><div class="activity-time">${dateTime(event.at)}</div></article>`).join("")}</div>`;
}

function attention(data) {
  const pending = state.messages.filter((message) => !message.acknowledgedAt).length;
  const failed = data.counts.failed;
  if (!pending && !failed && data.worker.running) return `<div class="empty">Everything looks healthy. No pending messages or failed tasks.</div>`;
  return `<div class="attention">${pending ? `<div><span class="status pending">${pending} pending</span><p>Messages are waiting for an agent response.</p></div>` : ""}${failed ? `<div><span class="status failed">${failed} failed</span><p>Review failed or timed-out tasks.</p></div>` : ""}${!data.worker.running ? `<div><span class="status failed">worker offline</span><p>Start the Codex worker to process tasks automatically.</p></div>` : ""}</div>`;
}

function renderOverview() {
  const data = state.overview;
  if (!data) return;
  const counts = data.counts;
  $("view-overview").innerHTML = shell("Overview", "A live view of your local AI workforce and the work moving between agents.", `<div class="metrics"><article class="card metric"><div class="metric-value metric-accent">${data.agents.length}</div><div class="metric-label">Registered agents</div></article><article class="card metric"><div class="metric-value">${counts.active}</div><div class="metric-label">Active tasks</div></article><article class="card metric"><div class="metric-value">${counts.completed}</div><div class="metric-label">Completed tasks</div></article><article class="card metric"><div class="metric-value">${counts.failed}</div><div class="metric-label">Failures</div></article><article class="card metric"><div class="metric-value metric-accent">${data.worker.running ? "ON" : "OFF"}</div><div class="metric-label">Codex worker${data.worker.pid ? ` · PID ${data.worker.pid}` : ""}</div></article></div><div class="overview-grid">${panel("Agents at a glance", renderAgents(data.agents), `${data.agents.length} registered`)}${panel("Latest communications", renderMessages(state.messages.slice(0, 5)), "most recent")}</div><div class="overview-grid">${panel("Recent task assignments", renderTaskRows(data.recentTasks.slice(0, 6)), `${data.recentTasks.length} recent`)}${panel("What needs attention", attention(data), "watch list")}</div>`);
  bindTaskClicks();
}

function renderAgentsView() {
  $("view-agents").innerHTML = shell("Agents", "Every model connected to the bridge, its role, capabilities, and heartbeat.", renderAgents(state.overview?.agents ?? []));
}

function detailMarkup() {
  if (!state.selectedTask || state.selectedTask.taskId !== state.selectedTaskId) return "";
  return `<section class="panel detail-panel" data-task-detail><div class="panel-heading"><h3>${esc(state.selectedTaskId)}</h3><span class="muted">full task details</span></div><pre class="detail">${esc(JSON.stringify(state.selectedTask, null, 2))}</pre></section>`;
}

function renderTasksView() {
  const tasks = (state.overview?.recentTasks ?? [])
    .filter((task) => state.taskFilter === "all" || task.status === state.taskFilter)
    .filter((task) => !state.search || `${task.taskId} ${task.prompt}`.toLowerCase().includes(state.search.toLowerCase()));
  const tools = `<div class="toolbar"><select class="select" id="taskFilter"><option value="all">All statuses</option><option value="running">Running</option><option value="queued">Queued</option><option value="completed">Completed</option><option value="failed">Failed</option><option value="cancelled">Cancelled</option></select><input class="search" id="taskSearch" placeholder="Search assignments…" value="${esc(state.search)}" /></div>`;
  $("view-tasks").innerHTML = shell("Task assignments", "See who received each task, what state it is in, and what changed.", `${panel("All assignments", renderTaskRows(tasks), `${tasks.length} shown`)}${detailMarkup()}`, tools);
  $("taskFilter").value = state.taskFilter;
  $("taskFilter").onchange = (event) => { state.taskFilter = event.target.value; renderTasksView(); };
  $("taskSearch").oninput = (event) => { state.search = event.target.value; renderTasksView(); };
  bindTaskClicks();
}

function renderMessagesView() {
  const messages = state.messages.filter((message) => state.messageFilter === "all" || message.kind === state.messageFilter);
  const tools = `<div class="toolbar"><select class="select" id="messageFilter"><option value="all">All message types</option><option value="task">Tasks</option><option value="result">Results</option><option value="question">Questions</option><option value="answer">Answers</option><option value="status">Status</option></select></div>`;
  $("view-messages").innerHTML = shell("Communications", "The shared conversation stream between primary and subordinate agents.", panel("Message stream", renderMessages(messages), `${messages.length} messages`), tools);
  $("messageFilter").value = state.messageFilter;
  $("messageFilter").onchange = (event) => { state.messageFilter = event.target.value; renderMessagesView(); };
}

function renderActivityView() {
  $("view-activity").innerHTML = shell("Activity timeline", "A chronological view of task state changes and agent communications.", renderActivity());
}

function bindTaskClicks() {
  document.querySelectorAll("[data-task]").forEach((node) => node.addEventListener("click", () => selectTask(node.dataset.task)));
}

async function selectTask(taskId) {
  state.selectedTaskId = taskId;
  state.selectedTask = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`).then((response) => response.json());
  renderTasksView();
  requestAnimationFrame(() => document.querySelector("[data-task-detail]")?.scrollIntoView({ behavior: "smooth", block: "nearest" }));
}

function renderAll() {
  if (!state.overview) return;
  $("navAgentCount").textContent = state.overview.agents.length;
  $("navTaskCount").textContent = state.overview.recentTasks.length;
  $("navMessageCount").textContent = state.messages.filter((message) => !message.acknowledgedAt).length;
  $("workerDot").className = `dot ${state.overview.worker.running ? "live" : "error"}`;
  $("workerText").textContent = state.overview.worker.running ? `online · PID ${state.overview.worker.pid}` : "offline";
  renderOverview();
  renderAgentsView();
  renderTasksView();
  renderMessagesView();
  renderActivityView();
  showView(state.view);
}

function showView(view) {
  state.view = view;
  document.querySelectorAll(".view").forEach((node) => node.classList.toggle("active", node.id === `view-${view}`));
  document.querySelectorAll(".nav-item").forEach((node) => node.classList.toggle("active", node.dataset.view === view));
}

function updateOverview(data) {
  const signature = JSON.stringify({ agents: data.agents, worker: data.worker, counts: data.counts, recentTasks: data.recentTasks });
  state.overview = data;
  if (signature === state.overviewSignature) return;
  state.overviewSignature = signature;
  renderAll();
}

async function refreshMessages() {
  const messages = await fetch("/api/messages").then((response) => response.json());
  const signature = JSON.stringify(messages);
  state.messages = messages;
  if (signature !== state.messagesSignature) {
    state.messagesSignature = signature;
    renderAll();
  }
}

function connect() {
  const events = new EventSource("/api/events");
  events.onmessage = (event) => {
    const data = JSON.parse(event.data);
    $("connectionDot").className = "dot live";
    $("connectionText").textContent = `Live · updated ${time(data.generatedAt)}`;
    updateOverview(data);
  };
  events.onerror = () => { $("connectionDot").className = "dot error"; $("connectionText").textContent = "Disconnected · retrying"; };
}

document.querySelectorAll(".nav-item").forEach((node) => node.addEventListener("click", () => showView(node.dataset.view)));
fetch("/api/overview").then((response) => response.json()).then(updateOverview);
refreshMessages();
connect();
setInterval(refreshMessages, 2500);
