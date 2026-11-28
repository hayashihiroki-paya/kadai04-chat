/* global $ */
// Firebaseの匿名認証と、ルーム単位のFirestore同期を行います。
import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
    getAuth,
    signInAnonymously,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
    arrayUnion,
    doc,
    getFirestore,
    onSnapshot,
    runTransaction,
    serverTimestamp,
    setDoc,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";

const firebaseConfig = {
    apiKey: "AIzaSyCM34NPzB9CDQdTFKdgabjVHD8V-dxDfhw",
    authDomain: "dot-and-box-acde5.firebaseapp.com",
    projectId: "dot-and-box-acde5",
    storageBucket: "dot-and-box-acde5.firebasestorage.app",
    messagingSenderId: "734084617388",
    appId: "1:734084617388:web:b8042e5a25bf72da367b09",
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

// 盤面は従来どおり5列×3行です。
const gridRows = 5;
const gridCols = 3;
const blockCount = gridRows * gridCols;
const horizontalLineCount = (gridCols + 1) * gridRows;
const verticalLineCount = gridCols * (gridRows + 1);

const blockSize = 170;
const barHThick = 20;
const barVThick = 20;
const margin = 20;

let currentUid = null;
let roomId = new URLSearchParams(window.location.search).get("room")?.trim() ?? "";
let roomState = null;
let roomUnsubscribe = null;
let isRoomBusy = false;

function createEmptyBoard() {
    return {
        blocks: Array(blockCount).fill(null),
        horizontal: Array(horizontalLineCount).fill(null),
        vertical: Array(verticalLineCount).fill(null),
    };
}

function normalizeBoard(board = {}) {
    const emptyBoard = createEmptyBoard();

    return {
        blocks: Array.isArray(board.blocks) && board.blocks.length === blockCount
            ? [...board.blocks]
            : emptyBoard.blocks,
        horizontal: Array.isArray(board.horizontal) && board.horizontal.length === horizontalLineCount
            ? [...board.horizontal]
            : emptyBoard.horizontal,
        vertical: Array.isArray(board.vertical) && board.vertical.length === verticalLineCount
            ? [...board.vertical]
            : emptyBoard.vertical,
    };
}

function setRoomStatus(message, state = "info") {
    $("#roomStatus").text(message).attr("data-state", state);
}

function errorMessage(error) {
    console.error(error);
    return error instanceof Error ? error.message : "処理に失敗しました。";
}

function roomReference(id = roomId) {
    return doc(db, "rooms", id);
}

function updateRoomUrl(id) {
    const url = new URL(window.location.href);
    url.searchParams.set("room", id);
    window.history.replaceState({}, "", url);
    roomId = id;
    $("#roomLink").val(url.toString());
    $("#roomShare").prop("hidden", false);
    $("#createRoomButton").prop("hidden", true);
}

function playerLabel(index, players = roomState?.players ?? []) {
    const playerUid = players[index];
    if (!playerUid) {
        return index === 0 ? "先手（参加待ち）" : "後手（参加待ち）";
    }

    const role = index === 0 ? "先手" : "後手";
    const self = playerUid === currentUid ? "（あなた）" : "";
    return `${role}${self} · ${playerUid.slice(0, 8)}`;
}

function playerColorClass(playerUid) {
    if (!playerUid || !roomState) {
        return "colorNotSelected";
    }
    if (roomState.players[0] === playerUid) {
        return "colorSelectedPlayer1";
    }
    if (roomState.players[1] === playerUid) {
        return "colorSelectedPlayer2";
    }
    return "colorNotSelected";
}

function setOwnedColor(element, playerUid) {
    $(element)
        .removeClass("colorNotSelected colorSelectedPlayer1 colorSelectedPlayer2")
        .addClass(playerColorClass(playerUid));
}

function canPlay() {
    return Boolean(
        currentUid
        && roomState
        && roomState.players.length === 2
        && roomState.players.includes(currentUid)
        && roomState.currentTurn === currentUid
        && !roomState.gameFinished
        && !isRoomBusy
    );
}

function renderRoomState() {
    const state = roomState;
    const players = state?.players ?? [];
    const board = state ? normalizeBoard(state.board) : createEmptyBoard();
    const scores = state?.scores ?? { player1: 0, player2: 0 };

    $("#user01 .playerName").text(playerLabel(0, players));
    $("#user02 .playerName").text(playerLabel(1, players));
    $("#user01 .playerScore").text(scores.player1 ?? 0);
    $("#user02 .playerScore").text(scores.player2 ?? 0);
    $("#resetButton").prop("disabled", !currentUid || !players.includes(currentUid) || isRoomBusy);

    $(".block").each(function (index) {
        setOwnedColor(this, board.blocks[index]);
    });
    $(".barHorizontal").each(function (index) {
        setOwnedColor(this, board.horizontal[index]);
        $(this).toggleClass("isDisabled", !canPlay() || Boolean(board.horizontal[index]));
    });
    $(".barVertical").each(function (index) {
        setOwnedColor(this, board.vertical[index]);
        $(this).toggleClass("isDisabled", !canPlay() || Boolean(board.vertical[index]));
    });

    if (!state) {
        $(".currentPlayerName").text("ルームに参加すると対戦できます");
        $("#popupWindow").hide();
        return;
    }

    const currentTurnIndex = players.indexOf(state.currentTurn);
    $(".currentPlayerName").text(
        currentTurnIndex < 0 ? "対戦相手の参加待ち" : `${playerLabel(currentTurnIndex, players)}の番`,
    );

    if (players.length < 2) {
        setRoomStatus("ルームを作成しました。共有URLを相手に送ってください。対戦相手の参加を待っています。");
    } else if (state.gameFinished) {
        setRoomStatus("ゲーム終了。リセットすると同じルームでもう一度遊べます。");
    } else {
        setRoomStatus(canPlay() ? "あなたの番です。線を選んでください。" : "対戦中です。相手の番です。");
    }

    if (state.gameFinished) {
        const winnerIndex = scores.player1 > scores.player2 ? 0 : 1;
        $(".winnersName").text(playerLabel(winnerIndex, players));
        $("#popupWindow").show();
    } else {
        $("#popupWindow").hide();
    }
}

function subscribeToRoom() {
    if (roomUnsubscribe) {
        roomUnsubscribe();
    }

    roomUnsubscribe = onSnapshot(
        roomReference(),
        (snapshot) => {
            if (!snapshot.exists()) {
                roomState = null;
                setRoomStatus("指定されたルームが見つかりません。", "error");
                renderRoomState();
                return;
            }

            const data = snapshot.data();
            roomState = {
                players: Array.isArray(data.players) ? data.players : [],
                board: normalizeBoard(data.board),
                currentTurn: typeof data.currentTurn === "string" ? data.currentTurn : "",
                scores: {
                    player1: Number(data.scores?.player1 ?? 0),
                    player2: Number(data.scores?.player2 ?? 0),
                },
                gameFinished: Boolean(data.gameFinished),
            };
            renderRoomState();
        },
        (error) => {
            setRoomStatus(`ルームの同期に失敗しました: ${error.message}`, "error");
        },
    );
}

async function joinRoom(id) {
    const targetRoomRef = roomReference(id);

    // 読み取りと参加枠の更新をトランザクションにまとめ、同時参加でも3人目を防ぎます。
    await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(targetRoomRef);
        if (!snapshot.exists()) {
            throw new Error("指定されたルームが見つかりません。");
        }

        const players = Array.isArray(snapshot.data().players) ? snapshot.data().players : [];
        if (players.includes(currentUid)) {
            return;
        }
        if (players.length >= 2) {
            throw new Error("このルームは満員です。別のルームを作成してください。");
        }

        // 要件どおりarrayUnionでUIDを追加します。
        transaction.update(targetRoomRef, { players: arrayUnion(currentUid) });
    });

    updateRoomUrl(id);
    subscribeToRoom();
}

async function createRoom() {
    if (!currentUid || isRoomBusy) {
        return;
    }

    isRoomBusy = true;
    $("#createRoomButton").prop("disabled", true);
    setRoomStatus("ルームを作成しています。");
    renderRoomState();

    try {
        // URL共有用のルームIDを暗号学的乱数UUIDで作成します。
        const newRoomId = crypto.randomUUID();
        const initialRoom = {
            roomId: newRoomId,
            players: [currentUid],
            board: createEmptyBoard(),
            currentTurn: currentUid,
            scores: { player1: 0, player2: 0 },
            gameFinished: false,
            createdAt: serverTimestamp(),
        };

        await setDoc(roomReference(newRoomId), initialRoom);
        updateRoomUrl(newRoomId);
        subscribeToRoom();
    } catch (error) {
        setRoomStatus(`ルームを作成できませんでした: ${errorMessage(error)}`, "error");
    } finally {
        isRoomBusy = false;
        $("#createRoomButton").prop("disabled", false);
        renderRoomState();
    }
}

function adjacentBlocks(axis, index) {
    if (axis === "horizontal") {
        const row = Math.floor(index / gridRows);
        const col = index % gridRows;
        return [
            row > 0 ? (row - 1) * gridRows + col : -1,
            row < gridCols ? row * gridRows + col : -1,
        ].filter((blockIndex) => blockIndex >= 0);
    }

    const row = Math.floor(index / (gridRows + 1));
    const col = index % (gridRows + 1);
    return [
        col > 0 ? row * gridRows + col - 1 : -1,
        col < gridRows ? row * gridRows + col : -1,
    ].filter((blockIndex) => blockIndex >= 0);
}

function blockIsComplete(board, blockIndex) {
    const row = Math.floor(blockIndex / gridRows);
    const col = blockIndex % gridRows;
    const top = row * gridRows + col;
    const bottom = (row + 1) * gridRows + col;
    const left = row * (gridRows + 1) + col;
    const right = left + 1;

    return Boolean(
        board.horizontal[top]
        && board.horizontal[bottom]
        && board.vertical[left]
        && board.vertical[right],
    );
}

async function playLine(axis, index) {
    if (!canPlay()) {
        return;
    }

    isRoomBusy = true;
    renderRoomState();

    let actionError = "";
    try {
        const targetRoomRef = roomReference();
        await runTransaction(db, async (transaction) => {
            const snapshot = await transaction.get(targetRoomRef);
            if (!snapshot.exists()) {
                throw new Error("ルームが見つかりません。");
            }

            const data = snapshot.data();
            const players = Array.isArray(data.players) ? data.players : [];
            if (players.length !== 2 || !players.includes(currentUid)) {
                throw new Error("2人が参加すると対戦できます。");
            }
            if (data.gameFinished) {
                throw new Error("ゲームは終了しています。");
            }
            if (data.currentTurn !== currentUid) {
                throw new Error("現在は相手の番です。");
            }

            const board = normalizeBoard(data.board);
            const lines = axis === "horizontal" ? board.horizontal : board.vertical;
            if (!Number.isInteger(index) || index < 0 || index >= lines.length || lines[index]) {
                throw new Error("その線はすでに引かれています。");
            }
            lines[index] = currentUid;

            let earnedPoints = 0;
            for (const blockIndex of adjacentBlocks(axis, index)) {
                if (board.blocks[blockIndex] === null && blockIsComplete(board, blockIndex)) {
                    board.blocks[blockIndex] = currentUid;
                    earnedPoints += 1;
                }
            }

            const scores = {
                player1: Number(data.scores?.player1 ?? 0),
                player2: Number(data.scores?.player2 ?? 0),
            };
            const playerIndex = players.indexOf(currentUid);
            scores[playerIndex === 0 ? "player1" : "player2"] += earnedPoints;

            const gameFinished = scores.player1 + scores.player2 >= blockCount;
            const nextTurn = earnedPoints > 0
                ? currentUid
                : players[playerIndex === 0 ? 1 : 0];

            // 盤面、得点、手番、終了状態を一度に更新します。
            transaction.update(targetRoomRef, {
                board,
                currentTurn: nextTurn,
                scores,
                gameFinished,
            });
        });
    } catch (error) {
        actionError = errorMessage(error);
    } finally {
        isRoomBusy = false;
        renderRoomState();
        if (actionError) {
            setRoomStatus(actionError, "error");
        }
    }
}

async function resetRoom() {
    if (!roomState || !roomState.players.includes(currentUid) || isRoomBusy) {
        return;
    }
    if (!window.confirm("このルームの盤面とスコアをリセットしますか？")) {
        return;
    }

    isRoomBusy = true;
    renderRoomState();
    let actionError = "";
    try {
        const targetRoomRef = roomReference();
        await runTransaction(db, async (transaction) => {
            const snapshot = await transaction.get(targetRoomRef);
            if (!snapshot.exists()) {
                throw new Error("ルームが見つかりません。");
            }
            const players = Array.isArray(snapshot.data().players) ? snapshot.data().players : [];
            if (!players.includes(currentUid)) {
                throw new Error("このルームの参加者ではありません。");
            }

            transaction.update(targetRoomRef, {
                board: createEmptyBoard(),
                currentTurn: players[0] ?? "",
                scores: { player1: 0, player2: 0 },
                gameFinished: false,
            });
        });
    } catch (error) {
        actionError = `リセットできませんでした: ${errorMessage(error)}`;
    } finally {
        isRoomBusy = false;
        renderRoomState();
        if (actionError) {
            setRoomStatus(actionError, "error");
        }
    }
}

function drawBoard() {
    $("#blockSpace").css({
        width: (blockSize + margin) * gridRows + margin,
        height: (blockSize + margin) * gridCols + margin,
        top: "50%",
        left: "50%",
        transform: "translate(-50%, -50%)",
    });

    for (let row = 0; row < gridCols; row += 1) {
        for (let col = 0; col < gridRows; col += 1) {
            const block = $('<div class="block colorNotSelected"></div>');
            block.css({
                position: "absolute",
                top: row * (blockSize + margin) + margin,
                left: col * (blockSize + margin) + margin,
                width: blockSize,
                height: blockSize,
                border: "1px solid black",
            });
            $("#blockSpace").append(block);
        }
    }

    for (let row = 0; row < gridCols + 1; row += 1) {
        for (let col = 0; col < gridRows; col += 1) {
            const index = row * gridRows + col;
            const bar = $('<div class="barHorizontal colorNotSelected"></div>');
            bar.attr("data-index", index).css({
                top: row * (blockSize + margin),
                left: col * (blockSize + margin) + margin,
                width: blockSize,
                height: barHThick,
            });
            $("#blockSpace").append(bar);
        }
    }

    for (let row = 0; row < gridCols; row += 1) {
        for (let col = 0; col < gridRows + 1; col += 1) {
            const index = row * (gridRows + 1) + col;
            const bar = $('<div class="barVertical colorNotSelected"></div>');
            bar.attr("data-index", index).css({
                top: row * (blockSize + margin) + margin,
                left: col * (blockSize + margin),
                width: barVThick,
                height: blockSize,
            });
            $("#blockSpace").append(bar);
        }
    }
}

drawBoard();

// 既存の盤面UIを保ちつつ、線の選択をルームトランザクションへ接続します。
$("#blockSpace").on("click", ".barHorizontal", function () {
    void playLine("horizontal", Number($(this).attr("data-index")));
});
$("#blockSpace").on("click", ".barVertical", function () {
    void playLine("vertical", Number($(this).attr("data-index")));
});
$("#createRoomButton").on("click", () => {
    void createRoom();
});
$("#resetButton").on("click", () => {
    void resetRoom();
});
$("#copyRoomLinkButton").on("click", async () => {
    try {
        await navigator.clipboard.writeText($("#roomLink").val());
        setRoomStatus("共有URLをコピーしました。");
    } catch (error) {
        setRoomStatus(`URLをコピーできませんでした: ${errorMessage(error)}`, "error");
    }
});
$("#playAgainButton").on("click", () => {
    void resetRoom();
});

async function startApp() {
    setRoomStatus("Firebaseに接続しています。");
    try {
        // 起動時に匿名認証し、作成・参加・手番判定に使うUIDを取得します。
        const credential = await signInAnonymously(auth);
        currentUid = credential.user.uid;
        $("#authStatus").text(`匿名認証済み · UID ${currentUid.slice(0, 8)}`);

        if (roomId) {
            if (roomId.includes("/")) {
                throw new Error("URLのroomパラメータが不正です。");
            }
            setRoomStatus("ルームに参加しています。");
            await joinRoom(roomId);
        } else {
            $("#createRoomButton").prop("hidden", false);
            setRoomStatus("新しいルームを作成するか、共有されたルームURLを開いてください。");
            renderRoomState();
        }
    } catch (error) {
        setRoomStatus(errorMessage(error), "error");
        $("#authStatus").text("認証またはルーム参加に失敗しました。");
        if (currentUid && !roomState) {
            $("#createRoomButton").prop("hidden", false);
        }
    }
}

renderRoomState();
void startApp();
