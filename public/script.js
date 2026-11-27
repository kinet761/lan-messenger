const state = {
    user: null,
    groups: [],
    users: [],
    active: null,
    timer: null,
    seenMessages: new Set(),
    hasLoadedMessages: false,
    unread: {},            // unread counts per chat, keyed like "GROUP:3" or "USER:7"
    lastActivityId: null   // highest message ID seen by the activity poll
};

let activityBusy = false;

const $ = (id) => document.getElementById(id);

const notificationSound = new Audio("/notification-sound.mp3");
const groupNotificationSound = new Audio("/group-notification-sound.wav");
notificationSound.preload = "auto";
groupNotificationSound.preload = "auto";

const initials = (name) =>
    name
        .split(/\s+/)
        .map((part) => part[0])
        .join("")
        .slice(0, 2)
        .toUpperCase();

async function api(url, options = {}) {
    const response = await fetch(url, {
        headers: { "Content-Type": "application/json" },
        ...options
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Request failed.");
    return data;
}

function showError(id, error) {
    $(id).textContent = error.message;
}

function openApp() {
    $("loginView").hidden = true;
    $("appView").hidden = false;
    startActivityPolling();
}

async function loadApp() {
    const data = await api("/api/bootstrap");
    state.user = data.user;
    state.groups = data.groups;
    state.users = data.users;
    openApp();
    renderSidebar();
}

function renderSidebar() {
    $("profileAvatar").textContent = initials(state.user.NAME);
    $("profileName").textContent = state.user.NAME;
    $("profileRole").textContent = state.user.ROLE;
    $("newGroupButton").hidden = state.user.ROLE !== "ADMIN";
    $("groupCount").textContent = state.groups.length || "";

    $("groups").innerHTML = state.groups.length
        ? state.groups.map((group) => chatButton(group, "GROUP", "▦")).join("")
        : '<div class="empty">No groups yet</div>';

    $("users").innerHTML = state.users.length
        ? state.users.map((user) => chatButton(user, "USER", initials(user.NAME))).join("")
        : '<div class="empty">No other users</div>';

    document.querySelectorAll(".chat-item").forEach((button) =>
        button.addEventListener("click", () =>
            selectChat(button.dataset.type, Number(button.dataset.id))
        )
    );
}

function chatButton(item, type, icon) {
    const active = state.active && state.active.type === type && state.active.id === item.ID
        ? " active"
        : "";
    const count = state.unread[`${type}:${item.ID}`] || 0;
    const badge = count ? `<span class="badge">${count > 99 ? "99+" : count}</span>` : "";
    return `<button class="chat-item ${type === "GROUP" ? "group" : ""}${active}" data-type="${type}" data-id="${item.ID}"><span class="avatar">${icon}</span><span class="chat-label">${escapeHtml(item.NAME)}</span>${badge}</button>`;
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (char) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;"
    })[char]);
}

function selectChat(type, id) {
    const list = type === "GROUP" ? state.groups : state.users;
    const item = list.find((entry) => entry.ID === id);
    if (!item) return;

    state.active = { type, id, name: item.NAME };
    state.seenMessages = new Set();
    state.hasLoadedMessages = false;
    delete state.unread[`${type}:${id}`];
    saveActivity();
    renderSidebar();
    $("appView").classList.add("chat-open");

    $("chatAvatar").hidden = false;
    $("chatAvatar").textContent = type === "GROUP" ? "▦" : initials(item.NAME);
    $("chatTitle").textContent = item.NAME;
    $("chatSubtitle").textContent = type === "GROUP" ? "Group conversation" : "Direct message";
    $("composer").hidden = false;
    $("membersButton").hidden = type !== "GROUP";
    loadMessages();
}

// One lightweight poll for ALL chats. It asks only for messages newer than the
// last ID we have seen, then updates badges, plays sounds and refreshes the open chat.
function startActivityPolling() {
    if (state.timer) return;
    restoreActivity();
    state.timer = setInterval(pollActivity, 3000);
    pollActivity();
}

// Badges and the last-seen message ID are saved per user in this browser,
// so they survive a page reload (and messages that arrived meanwhile get counted).
const activityStorageKey = () => `lantalk_activity_${state.user.ID}`;

function saveActivity() {
    try {
        localStorage.setItem(activityStorageKey(), JSON.stringify({
            lastActivityId: state.lastActivityId,
            unread: state.unread
        }));
    } catch (error) {
        console.warn("Could not save unread state.", error);
    }
}

function restoreActivity() {
    try {
        const saved = JSON.parse(localStorage.getItem(activityStorageKey()));
        if (saved && Number.isInteger(saved.lastActivityId)) {
            state.lastActivityId = saved.lastActivityId;
            state.unread = saved.unread && typeof saved.unread === "object" ? saved.unread : {};
        }
    } catch (error) {
        console.warn("Could not restore unread state.", error);
    }
}

function chatKeyFor(message) {
    if (message.RECIPIENT_TYPE === "GROUP") return `GROUP:${message.RECEIVED_BY}`;
    const otherUserId = message.SENT_BY === state.user.ID ? message.RECEIVED_BY : message.SENT_BY;
    return `USER:${otherUserId}`;
}

async function pollActivity() {
    if (!state.user || activityBusy) return;
    activityBusy = true;
    try {
        const query = state.lastActivityId === null ? "" : `?after=${state.lastActivityId}`;
        const data = await api(`/api/activity${query}`);
        if (!state.user) return;
        // The server returns at most 500 messages per call; if it hit that limit,
        // continue from the last one returned so nothing is skipped.
        state.lastActivityId = data.messages.length === 500
            ? data.messages[data.messages.length - 1].ID
            : data.latestId;

        const activeKey = state.active ? `${state.active.type}:${state.active.id}` : null;
        let refreshOpenChat = false;
        let unreadChanged = false;
        let unknownGroup = false;
        let soundFor = null;

        for (const message of data.messages) {
            const key = chatKeyFor(message);
            if (key === activeKey) {
                refreshOpenChat = true;
                continue;
            }
            if (message.SENT_BY === state.user.ID) continue;

            state.unread[key] = (state.unread[key] || 0) + 1;
            unreadChanged = true;
            if (message.RECIPIENT_TYPE === "GROUP") {
                soundFor = "GROUP";
                if (!state.groups.some((group) => group.ID === message.RECEIVED_BY)) unknownGroup = true;
            } else if (message.RECIPIENT_TYPE === "USER") {
                soundFor = "USER";
            }
        }

        saveActivity();
        if (unknownGroup) await loadApp();   // we were added to a new group: refresh the lists
        else if (unreadChanged) renderSidebar();
        if (soundFor) playNotificationSound(soundFor === "GROUP" ? groupNotificationSound : notificationSound);
        if (refreshOpenChat) loadMessages();
    } catch (error) {
        if (error.message.includes("log in")) switchUser();
    } finally {
        activityBusy = false;
    }
}

function playNotificationSound(sound) {
    sound.currentTime = 0;
    sound.play().catch((error) => console.warn("Unable to play notification sound.", error));
}

// "Today", "Yesterday", or a short date for the divider between days.
function dayLabel(date) {
    const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const daysAgo = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86400000);
    if (daysAgo === 0) return "Today";
    if (daysAgo === 1) return "Yesterday";
    const options = { weekday: "short", day: "numeric", month: "short" };
    if (date.getFullYear() !== new Date().getFullYear()) options.year = "numeric";
    return date.toLocaleDateString([], options);
}

// Builds the HTML for a conversation: a date divider whenever the day changes,
// and the sender's name only at the start of a run of messages from the same person.
function messagesHtml(messages) {
    let lastDay = "";
    let lastSender = null;
    return messages.map((message) => {
        const sent = new Date(message.SENT_AT);
        const day = sent.toDateString();
        const newDay = day !== lastDay;
        const mine = message.SENT_BY === state.user.ID;
        const showSender = !mine && (newDay || message.SENT_BY !== lastSender);
        lastDay = day;
        lastSender = message.SENT_BY;

        const divider = newDay ? `<div class="day-divider"><span>${dayLabel(sent)}</span></div>` : "";
        const sender = showSender ? `<div class="sender">${escapeHtml(message.SENDER_NAME)}</div>` : "";
        const time = sent.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        return `${divider}<div class="message ${mine ? "mine" : ""}"><div class="bubble">${sender}<div class="text">${escapeHtml(message.MESSAGE)}</div><div class="time">${time}</div></div></div>`;
    }).join("");
}

async function loadMessages() {
    if (!state.active) return;
    try {
        const data = await api(`/api/messages?recipientType=${state.active.type}&recipientId=${state.active.id}`);
        const isFirstLoad = !state.hasLoadedMessages;
        const hasNewIncomingMessage = data.messages.some(
            (message) => !state.seenMessages.has(message.ID) && message.SENT_BY !== state.user.ID
        );
        if (state.hasLoadedMessages && hasNewIncomingMessage) {
            if (state.active.type === "GROUP") {
                playNotificationSound(groupNotificationSound);
            }
            else {
                playNotificationSound(notificationSound);
            }
        }
        state.seenMessages = new Set(data.messages.map((message) => message.ID));
        state.hasLoadedMessages = true;

        const messages = $("messages");
        messages.innerHTML = data.messages.length
            ? messagesHtml(data.messages)
            : '<div class="welcome">No messages yet. Say hello!</div>';

        if (isFirstLoad) messages.scrollTop = messages.scrollHeight;
    } catch (error) {
        if (error.message.includes("log in")) switchUser();
        else if (error.message.includes("cannot access")) {
            closeChat();
            loadApp().catch(() => { });
        }
    }
}

// used when we lose access to the open chat, e.g. an admin took us out of the group
function closeChat() {
    state.active = null;
    $("chatAvatar").hidden = true;
    $("chatTitle").textContent = "Select a chat";
    $("chatSubtitle").textContent = "";
    $("composer").hidden = true;
    $("membersButton").hidden = true;
    $("messages").innerHTML = '<div class="welcome"><strong>Welcome to LAN Messenger</strong>Select a person or group to start chatting.</div>';
    $("appView").classList.remove("chat-open");
}

async function loadMembers() {
    try {
        const data = await api(`/api/groups/${state.active.id}/members`);
        const isAdmin = state.user.ROLE === "ADMIN";

        $("membersList").innerHTML = data.members.map((member) => {
            const you = member.ID === state.user.ID ? " (you)" : "";
            const removeButton = isAdmin && member.ID !== state.user.ID
                ? `<button type="button" class="remove-member" data-id="${member.ID}">Remove</button>`
                : "";
            return `<div class="member-row"><div><div class="member-name">${escapeHtml(member.NAME)}${you}</div><div class="member-role">${escapeHtml(member.ROLE)}</div></div>${removeButton}</div>`;
        }).join("");

        // only admins get the add box, and only people who aren't in the group yet are listed
        $("addMemberBox").hidden = !isAdmin;
        if (isAdmin) {
            const inGroup = new Set(data.members.map((member) => member.ID));
            const others = state.users.filter((user) => !inGroup.has(user.ID));
            $("addMemberSelect").innerHTML = others.length
                ? others.map((user) => `<option value="${user.ID}">${escapeHtml(user.NAME)}</option>`).join("")
                : "<option>Everyone is already in this group</option>";
            $("addMemberSelect").disabled = !others.length;
            $("addMemberButton").disabled = !others.length;
        }
    } catch (error) {
        showError("membersError", error);
    }
}

$("loginForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("loginError").textContent = "";
    try {
        await api("/api/login", {
            method: "POST",
            body: JSON.stringify({ accessCode: $("userId").value.trim() })
        });
        await loadApp();
    } catch (error) {
        showError("loginError", error);
    }
});

$("composer").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("messageInput");
    const message = input.value.trim();
    if (!message || !state.active) return;

    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    try {
        await api("/api/messages", {
            method: "POST",
            body: JSON.stringify({
                recipientType: state.active.type,
                recipientId: state.active.id,
                message
            })
        });
        input.value = "";
        await loadMessages();
        const messagesBox = $("messages");
        messagesBox.scrollTop = messagesBox.scrollHeight;
    } catch (error) {
        alert(error.message);
    } finally {
        button.disabled = false;
        input.focus();
    }
});

function switchUser() {
    clearInterval(state.timer);
    state.timer = null;
    state.unread = {};
    state.lastActivityId = null;
    state.user = null;
    state.active = null;
    $("appView").hidden = true;
    $("membersModal").hidden = true;
    $("loginView").hidden = false;
    $("userId").value = "";
    $("userId").focus();
}

$("switchButton").addEventListener("click", async () => {
    try {
        await api("/api/logout", { method: "POST" });
        switchUser();
    } catch (error) {
        alert(error.message);
    }
});

$("backButton").addEventListener("click", () => $("appView").classList.remove("chat-open"));

$("newGroupButton").addEventListener("click", () => {
    $("groupError").textContent = "";
    $("groupName").value = "";
    $("memberList").innerHTML = state.users
        .map((user) => `<label class="member"><input type="checkbox" value="${user.ID}"> ${escapeHtml(user.NAME)}</label>`)
        .join("");
    $("groupModal").hidden = false;
    $("groupName").focus();
});

$("cancelGroup").addEventListener("click", () => $("groupModal").hidden = true);

$("membersButton").addEventListener("click", async () => {
    if (!state.active || state.active.type !== "GROUP") return;
    $("membersError").textContent = "";
    $("membersTitle").textContent = `${state.active.name} members`;
    $("membersList").innerHTML = "";
    $("membersModal").hidden = false;
    await loadMembers();
});

$("closeMembers").addEventListener("click", () => $("membersModal").hidden = true);

$("addMemberButton").addEventListener("click", async () => {
    $("membersError").textContent = "";
    try {
        await api(`/api/groups/${state.active.id}/members`, {
            method: "POST",
            body: JSON.stringify({ userId: Number($("addMemberSelect").value) })
        });
        await loadMembers();
    } catch (error) {
        showError("membersError", error);
    }
});

// one listener on the whole list, the remove buttons are created again every time it loads
$("membersList").addEventListener("click", async (event) => {
    const button = event.target.closest(".remove-member");
    if (!button) return;
    if (!confirm("Remove this person from the group?")) return;
    $("membersError").textContent = "";
    try {
        await api(`/api/groups/${state.active.id}/members/${button.dataset.id}`, { method: "DELETE" });
        await loadMembers();
    } catch (error) {
        showError("membersError", error);
    }
});

$("groupForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("groupError").textContent = "";
    try {
        await api("/api/groups", {
            method: "POST",
            body: JSON.stringify({
                name: $("groupName").value.trim(),
                userIds: [...document.querySelectorAll("#memberList input:checked")]
                    .map((input) => Number(input.value))
            })
        });
        $("groupModal").hidden = true;
        const current = state.active;
        await loadApp();
        if (current) selectChat(current.type, current.id);
    } catch (error) {
        showError("groupError", error);
    }
});

api("/api/bootstrap")
    .then((data) => {
        state.user = data.user;
        state.groups = data.groups;
        state.users = data.users;
        openApp();
        renderSidebar();
    })
    .catch(() => { });
