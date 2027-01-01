let me = null;
let users = [];
let groups = [];
let openGroup = null; // group whose members are shown

const $ = (id) => document.getElementById(id);

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
})[char]);

async function api(url, method = "GET", body) {
    const response = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body && JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    // logged out, restricted or no longer an admin: go back to the chat page
    if (response.status === 401 || data.error === "Admin access required.") location.href = "/";
    if (!response.ok) throw new Error(data.error || "Request failed.");
    return data;
}

// runs an action, shows its error, then reloads so the page shows what the database really has
async function run(action, errorBox = "pageError") {
    $("pageError").textContent = "";
    $("membersError").textContent = "";
    try {
        await action();
    } catch (error) {
        $(errorBox).textContent = error.message;
    }
    await load().catch((error) => $("pageError").textContent = error.message);
}

async function load() {
    [{ users }, { groups }] = await Promise.all([api("/api/admin/users"), api("/api/admin/groups")]);
    renderUsers();
    renderGroups();
    if (openGroup) await renderMembers();
}

const statusButton = (item) => item.ACTIVE
    ? '<button type="button" class="status active" data-action="status" title="Click to restrict">Active</button>'
    : '<button type="button" class="status restricted" data-action="status" title="Click to make active">Restricted</button>';

function renderUsers() {
    const search = $("userSearch").value.trim().toLowerCase();
    const shown = users.filter((user) => user.NAME.toLowerCase().includes(search));
    $("userList").innerHTML = shown.map((user) => `
        <div class="member-row" data-id="${user.ID}">
            <div class="member-name">${escapeHtml(user.NAME)}${user.ID === me.ID ? " (you)" : ""}</div>
            <div class="member-actions">
                <select data-action="role">
                    <option value="MEMBER"${user.ROLE === "MEMBER" ? " selected" : ""}>Member</option>
                    <option value="ADMIN"${user.ROLE === "ADMIN" ? " selected" : ""}>Admin</option>
                </select>
                <button type="button" class="secondary" data-action="rename">Rename</button>
                <button type="button" class="secondary" data-action="code">Reset code</button>
                ${statusButton(user)}
            </div>
        </div>`).join("") || '<div class="empty">No users found</div>';
}

function renderGroups() {
    $("groupList").innerHTML = groups.map((group) => `
        <div class="member-row" data-id="${group.ID}">
            <div><div class="member-name">${escapeHtml(group.NAME)}</div><div class="member-role">${group.MEMBERS} member(s)</div></div>
            <div class="member-actions">
                <button type="button" class="secondary" data-action="members">Members</button>
                <button type="button" class="secondary" data-action="rename">Rename</button>
                ${statusButton(group)}
            </div>
        </div>`).join("") || '<div class="empty">No groups yet</div>';
}

async function renderMembers() {
    const { members } = await api(`/api/groups/${openGroup.ID}/members`);
    $("membersList").innerHTML = members.map((member) => `
        <div class="member-row">
            <div><div class="member-name">${escapeHtml(member.NAME)}</div><div class="member-role">${member.ROLE}${member.ACTIVE ? "" : " · restricted"}</div></div>
            ${member.ID === me.ID ? "" : `<button type="button" class="remove-member" data-id="${member.ID}">Remove</button>`}
        </div>`).join("") || '<div class="empty">No members</div>';

    const inGroup = new Set(members.map((member) => member.ID));
    const others = users.filter((user) => user.ACTIVE && !inGroup.has(user.ID));
    $("addMemberSelect").innerHTML = others.length
        ? others.map((user) => `<option value="${user.ID}">${escapeHtml(user.NAME)}</option>`).join("")
        : "<option>Everyone is already in this group</option>";
    $("addMemberSelect").disabled = $("addMemberButton").disabled = !others.length;
}

function showCode(name, code) {
    $("codeName").textContent = name;
    $("codeValue").textContent = code;
    $("newCode").hidden = false;
    window.scrollTo(0, 0);
}

// rename and status work the same way for users and groups
function renameOrToggle(action, item, url, warning) {
    if (action === "rename") {
        const name = prompt("New name:", item.NAME);
        if (name !== null) run(() => api(url, "PATCH", { name }));
    } else if (!item.ACTIVE || confirm(warning)) {
        run(() => api(url, "PATCH", { active: !item.ACTIVE }));
    }
}

$("userList").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const user = users.find((entry) => entry.ID === Number(button.closest(".member-row").dataset.id));

    if (button.dataset.action !== "code") {
        renameOrToggle(button.dataset.action, user, `/api/admin/users/${user.ID}`,
            `Restrict ${user.NAME}? They will be logged out and cannot log in. Their messages are kept.`);
    } else if (confirm(`Give ${user.NAME} a new access code? The old one stops working.`)) {
        run(async () => showCode(user.NAME, (await api(`/api/admin/users/${user.ID}/code`, "POST")).code));
    }
});

$("userList").addEventListener("change", (event) => {
    const select = event.target.closest('select[data-action="role"]');
    if (!select) return;
    const user = users.find((entry) => entry.ID === Number(select.closest(".member-row").dataset.id));
    if (!confirm(`Change the role of ${user.NAME} to ${select.value.toLowerCase()}?`)) return renderUsers();
    run(() => api(`/api/admin/users/${user.ID}`, "PATCH", { role: select.value }));
});

$("groupList").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const group = groups.find((entry) => entry.ID === Number(button.closest(".member-row").dataset.id));

    if (button.dataset.action !== "members") {
        renameOrToggle(button.dataset.action, group, `/api/admin/groups/${group.ID}`,
            `Restrict the group "${group.NAME}"? Members will not see it. Its messages are kept.`);
        return;
    }
    openGroup = group;
    $("membersTitle").textContent = `${group.NAME} members`;
    $("membersList").innerHTML = "";
    $("membersModal").hidden = false;
    run(async () => { }, "membersError");
});

$("membersList").addEventListener("click", (event) => {
    const button = event.target.closest(".remove-member");
    if (!button || !confirm("Remove this person from the group?")) return;
    run(() => api(`/api/groups/${openGroup.ID}/members/${button.dataset.id}`, "DELETE"), "membersError");
});

$("addMemberButton").addEventListener("click", () =>
    run(() => api(`/api/groups/${openGroup.ID}/members`, "POST", { userId: Number($("addMemberSelect").value) }), "membersError")
);

$("closeMembers").addEventListener("click", () => {
    openGroup = null;
    $("membersModal").hidden = true;
});

$("addUserForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const name = $("userName").value.trim();
    run(async () => {
        const { code } = await api("/api/admin/users", "POST", { name, role: $("userRole").value });
        $("userName").value = "";
        showCode(name, code);
    });
});

$("addGroupForm").addEventListener("submit", (event) => {
    event.preventDefault();
    run(async () => {
        await api("/api/groups", "POST", { name: $("groupName").value.trim() });
        $("groupName").value = "";
    });
});

$("userSearch").addEventListener("input", renderUsers);
$("closeCode").addEventListener("click", () => $("newCode").hidden = true);

run(async () => me = (await api("/api/bootstrap")).user);
