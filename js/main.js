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

// 広い画面では従来の寸法を保ち、小さい画面では盤面幅に合わせて縮小します。
const desktopBlockSize = 170;
const desktopBarThickness = 20;
const desktopMargin = 20;
const compactBreakpoint = 700;
const compactMargin = 10;
const compactMinimumBlockSize = 36;
const compactTouchTargetSize = 44;

let currentUid = null;
let roomId = new URLSearchParams(window.location.search).get("room")?.trim() ?? "";
let roomState = null;
let roomUnsubscribe = null;
let isRoomBusy = false;
let retryOperation = "startup";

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

function setRoomRecovery({ retry = false, createRoom = false } = {}) {
    $("#retryRoomButton").prop("hidden", !retry);
    $("#createRoomButton")
        .prop("hidden", !createRoom)
        .text(roomId ? "新しいルームを作成" : "対戦ルームを作成");
}

function errorMessage(error) {
    console.error(error);
    return error instanceof Error ? error.message : "処理に失敗しました。";
}

function showRoomError(error, operation = "join") {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("URL") || message.includes("不正")) {
        setRoomStatus("共有URLのルーム情報が正しくありません。URLを確認するか、新しいルームを作成してください。", "error");
        setRoomRecovery({ createRoom: Boolean(currentUid) });
    } else if (message.includes("満員")) {
        setRoomStatus("このルームは満員です。新しいルームを作成して相手に共有してください。", "error");
        setRoomRecovery({ createRoom: true });
    } else if (message.includes("見つかりません")) {
        setRoomStatus("ルームが見つかりません。URLを確認するか、新しいルームを作成してください。", "error");
        retryOperation = operation;
        setRoomRecovery({ retry: true, createRoom: true });
    } else {
        setRoomStatus("接続に失敗しました。通信状態を確認して再試行してください。", "error");
        retryOperation = operation;
        setRoomRecovery({ retry: true, createRoom: Boolean(currentUid) });
    }
    errorMessage(error);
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
    const identity = !currentUid ? "" : playerUid === currentUid ? "（あなた）" : "（相手）";
    return `${role}${identity}`;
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

function linePositionLabel(axis, index) {
    if (axis === "horizontal") {
        const row = Math.floor(index / gridRows) + 1;
        const col = (index % gridRows) + 1;
        return `横線、上から${row}本目、左から${col}本目`;
    }

    const row = Math.floor(index / (gridRows + 1)) + 1;
    const col = (index % (gridRows + 1)) + 1;
    return `縦線、上から${row}行目、左から${col}本目`;
}

function lineUnavailableReason(owner) {
    if (owner) {
        const ownerIndex = roomState?.players.indexOf(owner) ?? -1;
        return ownerIndex >= 0 ? `選択済み、${ownerIndex === 0 ? "先手" : "後手"}の線` : "選択済み";
    }
    if (isRoomBusy) {
        return "操作を処理中";
    }
    if (!roomState || !currentUid) {
        return "ルームに接続すると選択できます";
    }
    if (roomState.players.length < 2) {
        return "対戦相手の参加待ち";
    }
    if (!roomState.players.includes(currentUid)) {
        return "このルームの参加者ではありません";
    }
    if (roomState.gameFinished) {
        return "ゲーム終了";
    }
    if (roomState.currentTurn !== currentUid) {
        return "相手の番";
    }
    return "選択できます";
}

function updateLineControl(element, axis, index, owner) {
    const unavailableReason = lineUnavailableReason(owner);
    const unavailable = Boolean(owner) || !canPlay();
    const position = linePositionLabel(axis, index);
    const stateLabel = unavailable ? unavailableReason : "未選択、選択できます";

    $(element)
        .attr("aria-label", `${position}、${stateLabel}`)
        .attr("aria-pressed", String(Boolean(owner)))
        .attr("aria-disabled", String(unavailable))
        .toggleClass("isDisabled", unavailable);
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
        updateLineControl(this, "horizontal", index, board.horizontal[index]);
    });
    $(".barVertical").each(function (index) {
        setOwnedColor(this, board.vertical[index]);
        updateLineControl(this, "vertical", index, board.vertical[index]);
    });

    if (!state) {
        $(".currentPlayerName").text("ルームに参加すると対戦できます");
        $("#popupWindow").hide();
        return;
    }

    setRoomRecovery();

    const currentTurnIndex = players.indexOf(state.currentTurn);
    $(".currentPlayerName").text(
        currentTurnIndex < 0 ? "対戦相手の参加待ち" : `${playerLabel(currentTurnIndex, players)}の番`,
    );

    if (players.length < 2) {
        setRoomStatus("ルームを作成しました。共有URLを相手に送ってください。対戦相手の参加を待っています。");
    } else if (state.gameFinished) {
        setRoomStatus("ゲーム終了。リセットすると同じルームでもう一度遊べます。");
    } else {
        setRoomStatus(canPlay() ? "対戦開始。あなたの番です。" : "対戦中です。相手の番です。");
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
                showRoomError(new Error("ルームが見つかりません。"), "join");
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
            showRoomError(error, "join");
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

    let createError = null;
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
        createError = error;
    } finally {
        isRoomBusy = false;
        $("#createRoomButton").prop("disabled", false);
        renderRoomState();
        if (createError) {
            showRoomError(createError, "create");
        }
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

function getBoardMetrics() {
    const gameWindow = document.getElementById("gameMainWindow");
    const windowStyle = window.getComputedStyle(gameWindow);
    const horizontalPadding = Number.parseFloat(windowStyle.paddingLeft)
        + Number.parseFloat(windowStyle.paddingRight);
    // clientWidthには左右paddingが含まれるため、それを除いて盤面に使える幅を求めます。
    const availableWidth = gameWindow.clientWidth - horizontalPadding;
    const isCompact = window.matchMedia(`(max-width: ${compactBreakpoint}px)`).matches;
    const margin = isCompact ? compactMargin : desktopMargin;
    // タップ領域を盤面の外周に確保し、外端の線もスクロールなしで押せるようにします。
    const reservedTouchWidth = isCompact ? compactTouchTargetSize : 0;
    const maxBlockSize = Math.floor(
        (availableWidth - margin * (gridRows + 1) - reservedTouchWidth) / gridRows,
    );
    const blockSize = Math.max(
        isCompact ? compactMinimumBlockSize : 80,
        Math.min(desktopBlockSize, maxBlockSize),
    );
    const touchTargetSize = isCompact ? Math.min(compactTouchTargetSize, blockSize) : 0;
    const boardInset = touchTargetSize / 2;

    // モバイルでは線の厚みを間隔とそろえ、ブロックとの重なりや隙間を防ぎます。
    const barThickness = isCompact
        ? compactMargin
        : Math.min(desktopBarThickness, Math.max(14, Math.round(blockSize * 0.12)));

    return { blockSize, barThickness, margin, boardInset, touchTargetSize, isCompact };
}

function drawBoard() {
    const {
        blockSize,
        barThickness,
        margin,
        boardInset,
        touchTargetSize,
        isCompact,
    } = getBoardMetrics();
    const blockSpace = $("#blockSpace");
    const boardWidth = (blockSize + margin) * gridRows + margin + boardInset * 2;
    const boardHeight = (blockSize + margin) * gridCols + margin + boardInset * 2;
    const instructions = document.getElementById("gameInstructions");
    const instructionsBottom = instructions.offsetTop + instructions.offsetHeight;
    const compactBoardTop = instructionsBottom + 24;

    // 小さい画面では説明文の直下に盤面を置き、縦方向の大きな空白を作りません。
    // PCでは従来どおりゲーム領域の中央に配置します。
    $("#gameMainWindow").css(
        "min-height",
        isCompact ? `${compactBoardTop + boardHeight + 24}px` : "",
    );

    // 画面回転・リサイズ時は前の寸法の要素を捨て、同じ盤面を新しい寸法で描き直します。
    blockSpace.empty().css({
        width: boardWidth,
        height: boardHeight,
        top: isCompact ? compactBoardTop : "50%",
        left: "50%",
        transform: isCompact ? "translateX(-50%)" : "translate(-50%, -50%)",
    });
    // CSS側の透明なヒット領域にも、現在の画面に合わせた寸法を渡します。
    blockSpace[0].style.setProperty("--line-hit-target-size", `${touchTargetSize}px`);

    for (let row = 0; row < gridCols; row += 1) {
        for (let col = 0; col < gridRows; col += 1) {
            const block = $('<div class="block colorNotSelected"></div>');
            block.css({
                position: "absolute",
                top: row * (blockSize + margin) + margin + boardInset,
                left: col * (blockSize + margin) + margin + boardInset,
                width: blockSize,
                height: blockSize,
                border: "1px solid black",
            });
            blockSpace.append(block);
        }
    }

    for (let row = 0; row < gridCols + 1; row += 1) {
        for (let col = 0; col < gridRows; col += 1) {
            const index = row * gridRows + col;
            const bar = $('<button type="button" class="barHorizontal colorNotSelected" aria-pressed="false" aria-disabled="true"></button>');
            bar.attr("data-index", index).css({
                top: row * (blockSize + margin) + boardInset,
                left: col * (blockSize + margin) + margin + boardInset,
                width: blockSize,
                height: barThickness,
            });
            blockSpace.append(bar);
        }
    }

    for (let row = 0; row < gridCols; row += 1) {
        for (let col = 0; col < gridRows + 1; col += 1) {
            const index = row * (gridRows + 1) + col;
            const bar = $('<button type="button" class="barVertical colorNotSelected" aria-pressed="false" aria-disabled="true"></button>');
            bar.attr("data-index", index).css({
                top: row * (blockSize + margin) + margin + boardInset,
                left: col * (blockSize + margin) + boardInset,
                width: barThickness,
                height: blockSize,
            });
            blockSpace.append(bar);
        }
    }

    // DOMを作り直した後、Firestoreから受け取った盤面状態を色に反映します。
    renderRoomState();
}

drawBoard();

// 端末の回転やウィンドウ幅変更にも追従し、連続するresizeイベントはまとめて再描画します。
let boardResizeTimer = 0;
window.addEventListener("resize", () => {
    window.clearTimeout(boardResizeTimer);
    boardResizeTimer = window.setTimeout(drawBoard, 100);
});

// 既存の盤面UIを保ちつつ、線の選択をルームトランザクションへ接続します。
$("#blockSpace").on("click", ".barHorizontal", function () {
    if ($(this).attr("aria-disabled") === "true") {
        return;
    }
    void playLine("horizontal", Number($(this).attr("data-index")));
});
$("#blockSpace").on("click", ".barVertical", function () {
    if ($(this).attr("aria-disabled") === "true") {
        return;
    }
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
        $("#shareStatus").text("共有URLをコピーしました。").attr("data-state", "success");
    } catch (error) {
        errorMessage(error);
        $("#shareStatus")
            .text("URLをコピーできませんでした。URL欄を選択して手動でコピーしてください。")
            .attr("data-state", "error");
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
        $("#authStatus").text("匿名認証済み");

        if (roomId) {
            if (roomId.includes("/")) {
                throw new Error("URLのroomパラメータが不正です。");
            }
            setRoomStatus("ルームに参加しています。");
            await joinRoom(roomId);
        } else {
            setRoomRecovery({ createRoom: true });
            setRoomStatus("新しいルームを作成するか、共有されたルームURLを開いてください。");
            renderRoomState();
        }
    } catch (error) {
        $("#authStatus").text(currentUid ? "匿名認証済み" : "匿名認証に失敗しました");
        showRoomError(error, "startup");
    }
}

async function retryRoomConnection() {
    $("#retryRoomButton").prop("disabled", true);
    try {
        if (retryOperation === "create") {
            await createRoom();
        } else if (retryOperation === "startup" && !currentUid) {
            await startApp();
        } else if (roomId) {
            setRoomStatus("ルームに再接続しています。");
            await joinRoom(roomId);
        } else {
            await startApp();
        }
    } catch (error) {
        showRoomError(error, retryOperation);
    } finally {
        $("#retryRoomButton").prop("disabled", false);
    }
}

$("#retryRoomButton").on("click", () => {
    void retryRoomConnection();
});

renderRoomState();
void startApp();
