const state = {
    user: null,
    groups: [],
    users: [],
    active: null,
    timer: null,
    seenMessages: new Set(),
    hasLoadedMessages: false
};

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
    return `<button class="chat-item ${type === "GROUP" ? "group" : ""}${active}" data-type="${type}" data-id="${item.ID}"><span class="avatar">${icon}</span><span class="chat-label">${escapeHtml(item.NAME)}</span></button>`;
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
    renderSidebar();
    $("appView").classList.add("chat-open");

    $("chatAvatar").hidden = false;
    $("chatAvatar").textContent = type === "GROUP" ? "▦" : initials(item.NAME);
    $("chatTitle").textContent = item.NAME;
    $("chatSubtitle").textContent = type === "GROUP" ? "Group conversation" : "Direct message";
    $("composer").hidden = false;
    loadMessages();

    clearInterval(state.timer);
    state.timer = setInterval(loadMessages, 2000);
}

function playNotificationSound(sound) {
    sound.currentTime = 0;
    sound.play().catch((error) => console.warn("Unable to play notification sound.", error));
}

async function loadMessages() {
    if (!state.active) return;
    try {
        const data = await api(`/api/messages?recipientType=${state.active.type}&recipientId=${state.active.id}`);
        const isFirstLoad = !state.hasLoadedMessages;
        const hasNewIncomingMessage = data.messages.some(
            (message) => !state.seenMessages.has(message.ID) && message.SENT_BY !== state.user.ID
        );
        if (state.hasLoadedMessages && hasNewIncomingMessage){
            if (state.active.type === "GROUP") {
                playNotificationSound(groupNotificationSound);
            }
            else{
                playNotificationSound(notificationSound);
            }
        }
        state.seenMessages = new Set(data.messages.map((message) => message.ID));
        state.hasLoadedMessages = true;

        const messages = $("messages");
        messages.innerHTML = data.messages.length
            ? data.messages.map((message) => `<div class="message ${message.SENT_BY === state.user.ID ? "mine" : ""}"><div class="bubble"><div class="sender">${escapeHtml(message.SENDER_NAME)}</div>${escapeHtml(message.MESSAGE)}<span class="time">${new Date(message.SENT_AT).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span></div></div>`).join("")
            : '<div class="welcome">No messages yet. Say hello!</div>';

        // Only jump to the newest message when the chat is first opened
        if (isFirstLoad) messages.scrollTop = messages.scrollHeight;
    } catch (error) {
        if (error.message.includes("log in")) switchUser();
    }
}

$("loginForm").addEventListener("submit", async (eovent) => {
    event.preventDefault();
    $("loginError").textContent = "";
    try {
        await api("/api/login", {
            method: "POST",
            body: JSON.stringify({ userId: $("userId").value.trim() })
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
    } catch (error) {
        alert(error.message);
    } finally {
        button.disabled = false;
        input.focus();
    }
});

function switchUser() {
    clearInterval(state.timer);
    state.user = null;
    state.active = null;
    $("appView").hidden = true;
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
