pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import QtQuick.Window
import "NazoriLogic.js" as NazoriLogic
import "RoughLogic.js" as RoughLogic
import "RoughDictionary.js" as RoughDictionary

ApplicationWindow {
    id: window
    visible: true
    width: 920
    height: 420
    minimumWidth: 640
    minimumHeight: 300
    title: "なぞり入力"
    // Always-on-top without taking focus from the target app. KWin on
    // Wayland ignores this flag; the auto-registered KWin window rule
    // (see kwinrule.cpp) does the real work, as in fcitx5-flick-osk.
    flags: Qt.Tool | Qt.WindowStaysOnTopHint | Qt.WindowDoesNotAcceptFocus
    color: "#171923"

    property string statusText: KeyboardBridge.statusText
    property string messageText: ""
    property bool symbols: false

    // --- tracing state (in memory only; never persisted) ---
    property var decoder: null
    property bool tracing: false
    property string activeSource: ""   // "touch" | "mouse" | ""
    property int activeTouchId: -1
    property var ignoredTouchIds: []
    property real lastBoardX: 0
    property real lastBoardY: 0
    property string sentPreview: ""
    property string pendingPreview: ""
    property bool romajiWarn: false
    property string currentKeyId: ""
    property string flashKeyId: ""
    property bool inCancelZone: false
    property bool sendFailed: false
    property var tracePoints: []       // [{x, y}] in board units

    // --- accuracy mode: word-level pending + dictionary scoring ---
    // The whole trace is held (nothing sent while tracing); on release
    // the top dictionary candidate is sent, or a candidate bar is shown
    // when the top1-top2 margin is small / the word looks unknown.
    property bool accuracyTrace: false
    property var accuracySamples: []   // [{t, x, y}] relative ms
    property var roughScorer: null     // created lazily (dictionary size)
    property var candidateChoices: []  // candidates awaiting selection
    property string candidatePreview: ""
    property real lastCandidateMs: 0
    // Auxiliary key held down (tap-only keys), "" when none.
    property string auxHeldId: ""

    // --- opt-in trace recording capture (FR-14) ---
    // Snapshot at trace start: toggling recording mid-trace neither
    // starts recording the current trace nor (checked again at finish)
    // keeps recording after an explicit stop/delete.
    property bool recordThisTrace: false
    property var recordSamples: []
    property var recordEvents: []
    property real recordStartMs: 0
    property string recordPreset: ""
    property string recordSendMode: ""
    property bool recordTruncated: false

    // Symbol layer (tap only). Values are the ASCII key events sent via
    // the bridge, following the assignments already used by
    // fcitx5-flick-osk's symbol layer ("," -> 、, "[" -> 「, "/" -> ・,
    // "-" -> ー, "..." -> … under Mozc). What Mozc/JP layout actually
    // produces for each is NOT yet verified on the device (task T5-3);
    // labels show the intended character.
    readonly property var symbolKeys: [
        { label: "1", value: "1" }, { label: "2", value: "2" },
        { label: "3", value: "3" }, { label: "4", value: "4" },
        { label: "5", value: "5" }, { label: "6", value: "6" },
        { label: "7", value: "7" }, { label: "8", value: "8" },
        { label: "9", value: "9" }, { label: "0", value: "0" },
        { label: "、", value: "," }, { label: "。", value: "." },
        { label: "？", value: "?" }, { label: "！", value: "!" },
        { label: "「", value: "[" }, { label: "」", value: "]" },
        { label: "（", value: "(" }, { label: "）", value: ")" },
        { label: "・", value: "/" }, { label: "ー", value: "-" },
        { label: "戻る", value: "", action: "back" },
        { label: "…", value: "..." },
        { label: "-", value: "-" }, { label: ",", value: "," },
        { label: ".", value: "." }, { label: "/", value: "/" },
        { label: ";", value: ";" }, { label: "'", value: "'" },
        { label: "[", value: "[" },
        { label: "⌫", value: "", action: "backspace" }
    ]

    Connections {
        target: KeyboardBridge
        function onMessage(text) { window.showMessage(text) }
        function onStatusChanged() {
            window.statusText = KeyboardBridge.statusText
        }
    }
    Component.onCompleted: {
        const errors = NazoriLogic.validateLayout()
        if (errors.length > 0)
            showMessage("キー配列の定義に問題があります: " + errors.join("; "))
        KeyboardBridge.checkStatus()
        KeyboardBridge.flushPendingKwinMessage()
        if (KeyboardBridge.sendMode === "accuracy")
            scorerWarmTimer.start()
        if (RoughDictionary.ROUGH_DICTIONARY_INFO.entries < 1000)
            showMessage("精度優先モードの辞書は種辞書（"
                + RoughDictionary.ROUGH_DICTIONARY_INFO.entries
                + "語）のみです。tools/generate-dictionary.py で"
                + "Mozc辞書を生成して再ビルドすると語彙が増えます")
    }

    function showMessage(text) {
        messageText = text
        messageTimer.restart()
    }
    Timer {
        id: messageTimer
        interval: 6000
        onTriggered: window.messageText = ""
    }
    // Dictionary indexing takes ~1s in the QML JS engine with the full
    // Mozc dictionary; warm it shortly after startup / mode switch so
    // the first accuracy trace does not pay for it.
    Timer {
        id: scorerWarmTimer
        interval: 300
        onTriggered: window.ensureScorer()
    }
    Timer {
        id: flashTimer
        interval: 280
        onTriggered: window.flashKeyId = ""
    }
    // The decoder measures dwell from sample timestamps, so a finger held
    // still must keep producing samples (dwell confirm, kk/nn repeats).
    Timer {
        id: stillTimer
        interval: 20
        repeat: true
        running: window.tracing
        onTriggered: window.pushSample(window.lastBoardX, window.lastBoardY)
    }
    Timer {
        id: traceClearTimer
        interval: 450
        onTriggered: {
            window.tracePoints = []
            traceCanvas.requestPaint()
        }
    }

    function clearPreview() {
        sentPreview = ""
        pendingPreview = ""
        romajiWarn = false
    }
    function presetLabel() {
        return KeyboardBridge.sensitivityPreset === "careful" ? "慎重"
             : KeyboardBridge.sensitivityPreset === "fast" ? "高速" : "標準"
    }
    function sendModeLabel() {
        return KeyboardBridge.sendMode === "immediate" ? "即時"
             : KeyboardBridge.sendMode === "accuracy" ? "精度優先" : "標準"
    }
    function cyclePreset() {
        const order = ["careful", "standard", "fast"]
        const i = order.indexOf(KeyboardBridge.sensitivityPreset)
        KeyboardBridge.sensitivityPreset = order[(i + 1) % order.length]
        showMessage("感度: " + presetLabel() + "（次のなぞりから反映）")
    }
    function cycleSendMode() {
        const order = ["immediate", "standard", "accuracy"]
        const i = order.indexOf(KeyboardBridge.sendMode)
        KeyboardBridge.sendMode = order[(i + 1) % order.length]
        if (KeyboardBridge.sendMode === "accuracy")
            scorerWarmTimer.restart()
        showMessage("送信: " + sendModeLabel() + "（次のなぞりから反映）")
    }

    // --- accuracy mode (dictionary scoring) -----------------------------
    function ensureScorer() {
        if (!roughScorer)
            roughScorer = RoughLogic.createScorer(
                RoughDictionary.ROUGH_DICTIONARY)
        return roughScorer
    }
    function clearCandidates() {
        candidateChoices = []
        candidatePreview = ""
    }
    function sendChosen(word) {
        clearCandidates()
        clearPreview()
        if (KeyboardBridge.inputEnabled)
            KeyboardBridge.typeText(word)
        else
            showMessage("入力バックエンドが利用できないため送信できません")
    }
    // Throttled top-candidate preview while tracing in accuracy mode.
    function updateCandidatePreview() {
        if (!accuracyTrace || accuracySamples.length < 8)
            return
        const now = Date.now()
        if (now - lastCandidateMs < 200)
            return
        lastCandidateMs = now
        const result = ensureScorer().rank(accuracySamples, {
            deterministic: pendingPreview, limit: 3, preview: true
        })
        const dict = result.candidates.filter(function(c) {
            return !c.fallback
        })
        if (dict.length > 0)
            candidatePreview = dict[0].reading + "（" + dict[0].word + "）"
    }

    // --- decoder wiring -------------------------------------------------
    function recordSample(bx, by) {
        if (!recordThisTrace)
            return
        if (recordSamples.length >= 5000) {
            recordTruncated = true
            return
        }
        const pts = recordSamples
        pts.push({
            t: Math.round(Date.now() - recordStartMs),
            x: Math.round(bx * 10000) / 10000,
            y: Math.round(by * 10000) / 10000,
            device: activeSource
        })
        recordSamples = pts
    }
    function recordDecoderEvent(ev) {
        if (!recordThisTrace || ev.type === "pending")
            return
        const evs = recordEvents
        evs.push({
            t: Math.round(Date.now() - recordStartMs),
            type: ev.type,
            key: ev.key !== undefined ? ev.key : "",
            reason: ev.reason !== undefined ? ev.reason : "",
            score: ev.score !== undefined ? ev.score : null,
            tentative: ev.tentative === true,
            discarded: ev.discarded !== undefined ? ev.discarded : ""
        })
        recordEvents = evs
    }

    function onDecoderEvent(ev) {
        recordDecoderEvent(ev)
        if (ev.type === "commit") {
            if (accuracyTrace) {
                // Word-level pending: nothing is sent while tracing.
                // The deterministic sequence is only a fallback /
                // hybrid-scoring input; finishTrace() sends the chosen
                // candidate once the finger lifts.
                return
            }
            // Sequential send: each confirmed key goes out as soon as the
            // decoder releases it from the pending region.
            if (KeyboardBridge.inputEnabled) {
                KeyboardBridge.typeText(ev.key)
            } else if (!sendFailed) {
                sendFailed = true
                showMessage("入力バックエンドが利用できないため送信できません。プレビューは判定結果のみです")
            }
        } else if (ev.type === "confirm" && !ev.tentative) {
            flashKeyId = ev.key
            flashTimer.restart()
        } else if (ev.type === "pending") {
            sentPreview = ev.sent
            pendingPreview = ev.pending
            romajiWarn = !NazoriLogic.checkRomaji(ev.sent + ev.pending).ok
        } else if (ev.type === "cancel") {
            pendingPreview = ""
            romajiWarn = !NazoriLogic.checkRomaji(sentPreview).ok
            showMessage(sentPreview.length > 0
                ? "保留分を取り消しました（送信済みは残ります）"
                : "なぞりを取り消しました")
        }
    }

    function startTrace(bx, by, source) {
        accuracyTrace = KeyboardBridge.sendMode === "accuracy"
        accuracySamples = []
        clearCandidates()
        lastCandidateMs = 0
        decoder = NazoriLogic.createDecoder({
            preset: KeyboardBridge.sensitivityPreset,
            sendMode: KeyboardBridge.sendMode,
            // Accuracy mode holds the whole word; other modes use the
            // send mode's pending size.
            holdKeys: accuracyTrace ? 999 : undefined,
            onEvent: function(ev) { window.onDecoderEvent(ev) }
        })
        tracing = true
        activeSource = source
        sendFailed = false
        sentPreview = ""
        pendingPreview = ""
        romajiWarn = false
        tracePoints = []
        traceClearTimer.stop()
        lastBoardX = bx
        lastBoardY = by
        recordThisTrace = KeyboardBridge.traceRecording
        recordSamples = []
        recordEvents = []
        recordTruncated = false
        recordStartMs = Date.now()
        recordPreset = KeyboardBridge.sensitivityPreset
        recordSendMode = KeyboardBridge.sendMode
        recordSample(bx, by)
        if (accuracyTrace)
            accuracySamples.push({ t: 0, x: bx, y: by })
        decoder.begin({ t: Date.now(), x: bx, y: by, device: source })
        updateCurrent(bx, by)
        addTracePoint(bx, by)
    }

    function pushSample(bx, by) {
        if (!tracing || !decoder)
            return
        lastBoardX = bx
        lastBoardY = by
        recordSample(bx, by)
        if (accuracyTrace) {
            accuracySamples.push({
                t: Math.round(Date.now() - recordStartMs), x: bx, y: by
            })
            updateCandidatePreview()
        }
        decoder.push({ t: Date.now(), x: bx, y: by, device: activeSource })
        const snap = decoder.snapshot()
        inCancelZone = snap.inCancelZone
        updateCurrent(bx, by)
        addTracePoint(bx, by)
    }

    function finishTrace(bx, by, cancelledBySystem) {
        if (!tracing || !decoder)
            return
        // Releasing far outside the board (sides/bottom) cancels the
        // pending region, like the cancel zone above the board.
        const outside = bx < -0.5 || bx > NazoriLogic.BOARD.width + 0.5
                     || by > NazoriLogic.BOARD.height + 0.5
        recordSample(bx, by)
        let snap
        let isTap = false
        if (cancelledBySystem || outside) {
            decoder.cancel()
            snap = decoder.snapshot()
        } else {
            const result = decoder.end({ t: Date.now(), x: bx, y: by,
                                         device: activeSource })
            snap = result.snapshot
            isTap = result.tap
        }
        // Accuracy mode: choose what to send now that the finger lifted.
        // Confident top candidate -> send it; small margin or unknown
        // word -> candidate bar (nothing sent yet); tap / very short
        // deterministic output -> send it as-is (dictionary scoring is
        // unreliable for 1-2 keys).
        let accuracySentText = null
        if (accuracyTrace && !snap.cancelled) {
            const deterministic = snap.sent + snap.pending
            if (isTap || deterministic.length <= 2) {
                accuracySentText = deterministic
            } else {
                accuracySamples.push({
                    t: Math.round(Date.now() - recordStartMs), x: bx, y: by
                })
                const decision = ensureScorer().decide(accuracySamples, {
                    deterministic: deterministic, limit: 5
                })
                if (decision.action === "send") {
                    accuracySentText = decision.candidate.word
                } else if (decision.action === "choose") {
                    candidateChoices = decision.candidates
                    showMessage(decision.unknown
                        ? "辞書にない語かもしれません。候補を選んでください"
                        : "候補が近いので選んでください")
                } else {
                    accuracySentText = deterministic
                }
            }
            if (accuracySentText !== null && accuracySentText !== "") {
                if (KeyboardBridge.inputEnabled)
                    KeyboardBridge.typeText(accuracySentText)
                else
                    showMessage("入力バックエンドが利用できないため送信できません")
            }
            sentPreview = accuracySentText !== null ? accuracySentText : ""
            pendingPreview = ""
            romajiWarn = false
            candidatePreview = ""
        }
        accuracyTrace = false
        accuracySamples = []
        // Append only if recording is still on: an explicit stop or
        // delete during the trace must not be overridden.
        if (recordThisTrace && KeyboardBridge.traceRecording) {
            let discarded = ""
            for (let i = 0; i < recordEvents.length; ++i)
                if (recordEvents[i].type === "cancel")
                    discarded = recordEvents[i].discarded
            KeyboardBridge.appendTraceRecord({
                startedAt: new Date(recordStartMs).toISOString(),
                durationMs: Math.round(Date.now() - recordStartMs),
                device: activeSource,
                language: "ja",
                sensitivityPreset: recordPreset,
                sendMode: recordSendMode,
                board: { width: NazoriLogic.BOARD.width,
                         height: NazoriLogic.BOARD.height },
                outcome: snap.cancelled ? "cancelled" : "completed",
                tap: isTap,
                result: {
                    sent: snap.sent,
                    pending: snap.pending,
                    discarded: discarded,
                    finalText: accuracySentText !== null
                               ? accuracySentText
                               : snap.sent
                                 + (snap.cancelled ? "" : snap.pending)
                },
                samples: recordSamples,
                events: recordEvents,
                truncated: recordTruncated
            })
        }
        recordThisTrace = false
        recordSamples = []
        recordEvents = []
        tracing = false
        activeSource = ""
        activeTouchId = -1
        decoder = null
        inCancelZone = false
        currentKeyId = ""
        traceClearTimer.restart()
    }

    function updateCurrent(bx, by) {
        const key = NazoriLogic.keyAt(bx, by)
        currentKeyId = key ? key.id : ""
    }

    function addTracePoint(bx, by) {
        if (!KeyboardBridge.traceVisible)
            return
        const pts = tracePoints
        pts.push({ x: bx, y: by })
        if (pts.length > 800)
            pts.splice(0, pts.length - 800)
        tracePoints = pts
        traceCanvas.requestPaint()
    }

    // --- auxiliary keys ---------------------------------------------------
    function auxPress(key) {
        auxHeldId = key.id
        if (key.action === "backspace") {
            if (!KeyboardBridge.inputEnabled) {
                showMessage("入力バックエンドが利用できません")
                return
            }
            KeyboardBridge.pressBackspace()
        }
    }
    function auxRelease(key) {
        const wasHeld = auxHeldId
        auxHeldId = ""
        if (key.action === "backspace") {
            KeyboardBridge.releaseBackspace()
            return
        }
        if (wasHeld !== key.id)
            return
        if (key.action === "symbol-layer") {
            symbols = true
            return
        }
        if (!KeyboardBridge.inputEnabled) {
            showMessage("入力バックエンドが利用できません")
            return
        }
        // Converting/committing while the candidate bar is open first
        // sends the top candidate, so 変換 acts on the traced word.
        if (candidateChoices.length > 0
                && (key.action === "space" || key.action === "enter"))
            sendChosen(candidateChoices[0].word)
        clearPreview()
        if (key.action === "space")
            KeyboardBridge.sendKey("KEY_SPACE")
        else if (key.action === "enter")
            KeyboardBridge.sendKey("KEY_ENTER")
        else if (key.action === "eisu")
            KeyboardBridge.sendKey("KEY_ZENKAKUHANKAKU")
    }
    function auxCancel() {
        if (auxHeldId === "backspace")
            KeyboardBridge.releaseBackspace()
        auxHeldId = ""
    }

    // Press handling shared by touch and mouse. Returns true when this
    // press became the active pointer (trace or aux hold).
    function pointerPress(bx, by, source) {
        if (tracing || auxHeldId !== "")
            return false
        if (symbols)
            return false
        const key = NazoriLogic.keyAt(bx, by)
        if (!key)
            return false
        if (!key.traceable) {
            activeSource = source
            auxPress(key)
            return true
        }
        if (!KeyboardBridge.inputEnabled) {
            showMessage("入力バックエンドが利用できません")
            KeyboardBridge.checkStatus()
            return false
        }
        startTrace(bx, by, source)
        return true
    }
    function pointerMove(bx, by, source) {
        if (source !== activeSource)
            return
        if (tracing) {
            pushSample(bx, by)
        } else if (auxHeldId !== "") {
            updateCurrent(bx, by)
        }
    }
    function pointerRelease(bx, by, source, cancelledBySystem) {
        if (source !== activeSource)
            return
        if (tracing) {
            finishTrace(bx, by, cancelledBySystem)
        } else if (auxHeldId !== "") {
            const key = NazoriLogic.keyById[auxHeldId]
            updateCurrent(bx, by)
            if (cancelledBySystem
                    || (key.action !== "backspace"
                        && currentKeyId !== key.id))
                auxCancel()
            else
                auxRelease(key)
            activeSource = ""
            currentKeyId = ""
        }
    }

    ColumnLayout {
        anchors.fill: parent
        anchors.margins: 10
        spacing: 6

        // Header: drag to move (buttons stay clickable above the drag area)
        Item {
            Layout.fillWidth: true
            Layout.preferredHeight: 38
            MouseArea {
                anchors.fill: parent
                onPressed: window.startSystemMove()
            }
            RowLayout {
                anchors.fill: parent
                spacing: 8
                Label {
                    text: "なぞり入力"
                    color: "white"; font.pixelSize: 18; font.bold: true
                }
                Label {
                    Layout.fillWidth: true
                    horizontalAlignment: Text.AlignHCenter
                    textFormat: Text.RichText
                    font.pixelSize: 20
                    color: "#aebbd0"
                    text: window.candidateChoices.length > 0
                        ? "候補を選んでください"
                        : (window.accuracyTrace
                           && window.candidatePreview !== "")
                        ? "<font color=\"#ffd166\"><u>"
                          + window.candidatePreview + "</u></font>"
                        : (window.sentPreview === ""
                           && window.pendingPreview === "")
                        ? (window.symbols ? "記号レイヤー（タップ入力）"
                                          : "なぞって入力")
                        : "<font color=\"#ffffff\">" + window.sentPreview
                          + "</font><font color=\""
                          + (window.inCancelZone ? "#ff7b72" : "#ffd166")
                          + "\"><u>" + window.pendingPreview + "</u></font>"
                          + (window.romajiWarn
                             ? " <font color=\"#ff7b72\">?</font>" : "")
                    Accessible.name: "プレビュー " + window.sentPreview
                                     + window.pendingPreview
                }
                ToolButton {
                    text: "感度:" + window.presetLabel()
                    Accessible.name: "感度プリセット切替"
                    onClicked: window.cyclePreset()
                }
                ToolButton {
                    text: "送信:" + window.sendModeLabel()
                    Accessible.name: "送信モード切替"
                    Accessible.description: "即時、標準（1キー遅延）、精度優先（単語単位保留＋辞書照合）"
                    onClicked: window.cycleSendMode()
                }
                ToolButton {
                    text: "軌跡:" + (KeyboardBridge.traceVisible ? "ON" : "OFF")
                    Accessible.name: "軌跡表示切替"
                    onClicked: KeyboardBridge.traceVisible =
                                   !KeyboardBridge.traceVisible
                }
                ToolButton {
                    text: KeyboardBridge.traceRecording ? "●記録中" : "記録:OFF"
                    highlighted: KeyboardBridge.traceRecording
                    Accessible.name: "軌跡記録の切替"
                    Accessible.description: "明示的に有効化したときだけ、なぞり軌跡をローカルファイルへ記録します。再起動すると自動でOFFに戻ります"
                    onClicked: KeyboardBridge.traceRecording =
                                   !KeyboardBridge.traceRecording
                }
                ToolButton {
                    text: "最前面"
                    Accessible.name: "KWinの最前面ルールを登録"
                    Accessible.description: "KDEで常に最前面に表示するウィンドウルールを登録します"
                    onClicked: KeyboardBridge.installKwinRule()
                }
                ToolButton {
                    text: "×"
                    Accessible.name: "終了"
                    onClicked: Qt.quit()
                }
            }
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: 6
            Label {
                Layout.fillWidth: true
                // The recording line is always shown while recording,
                // even when a transient message replaces the status.
                text: (KeyboardBridge.traceRecording
                       ? "● 軌跡記録中（ローカル保存・"
                         + KeyboardBridge.traceRecordCount + "件）\n"
                       : "")
                      + (window.messageText !== "" ? window.messageText
                                                   : window.statusText)
                color: window.messageText !== "" ? "#ffd166" : "#d9e2f2"
                wrapMode: Text.Wrap
                font.pixelSize: 11
                padding: 6
                background: Rectangle {
                    color: "#222938"; radius: 8
                    border.color: KeyboardBridge.traceRecording
                                  ? "#ff7b72" : "#38445a"
                }
            }
            ToolButton {
                text: "記録削除"
                Accessible.name: "軌跡記録ファイルを削除"
                Accessible.description: "記録ファイルを削除し、記録中なら停止します"
                onClicked: KeyboardBridge.deleteTraceLog()
            }
        }

        // Candidate bar (accuracy mode): shown only when the top
        // candidates are close or the word looks unknown. The
        // deterministic output is included as a fallback choice.
        RowLayout {
            Layout.fillWidth: true
            Layout.preferredHeight: window.candidateChoices.length > 0
                                    ? 46 : 0
            visible: window.candidateChoices.length > 0
            spacing: 6
            Repeater {
                model: window.candidateChoices
                delegate: Button {
                    required property var modelData
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    text: modelData.reading
                          + (modelData.fallback ? "（そのまま）" : "")
                          + "\n" + modelData.word
                    font.pixelSize: 13
                    Accessible.name: "候補 " + modelData.reading
                                     + " " + modelData.word
                    onClicked: window.sendChosen(modelData.word)
                }
            }
            Button {
                Layout.fillHeight: true
                text: "取消"
                Accessible.name: "候補を取消"
                onClicked: {
                    window.clearCandidates()
                    window.clearPreview()
                }
            }
        }

        // Cancel-zone hint strip. The zone itself is above the board
        // (decoder cancelY); this strip just makes the state visible.
        Rectangle {
            Layout.fillWidth: true
            Layout.preferredHeight: 20
            radius: 6
            color: window.inCancelZone ? "#5a2320" : "transparent"
            border.color: window.inCancelZone ? "#ff7b72" : "transparent"
            Label {
                anchors.centerIn: parent
                text: !window.tracing ? ""
                    : window.inCancelZone
                      ? "ここで離すと保留分を取り消し"
                      : "↑ 上へ滑らせて離すと保留分を取り消し"
                color: window.inCancelZone ? "#ffb4ab" : "#7d8aa5"
                font.pixelSize: 11
            }
        }

        // Board: letter/aux keys in normalized units (NazoriLogic.BOARD),
        // scaled independently in x/y to fit. Pointer coordinates are
        // converted back with the same scale, so decoder thresholds are
        // in key units regardless of window size.
        Item {
            id: boardArea
            Layout.fillWidth: true
            Layout.fillHeight: true

            Item {
                id: board
                anchors.centerIn: parent
                width: Math.min(parent.width,
                                parent.height * NazoriLogic.BOARD.width
                                              / NazoriLogic.BOARD.height)
                height: width * NazoriLogic.BOARD.height
                              / NazoriLogic.BOARD.width
                readonly property real unitX: width / NazoriLogic.BOARD.width
                readonly property real unitY: height / NazoriLogic.BOARD.height

                function toBoardX(px) { return px / unitX }
                function toBoardY(py) { return py / unitY }

                Repeater {
                    model: NazoriLogic.KEYS
                    delegate: NazoriKey {
                        required property var modelData
                        x: modelData.x * board.unitX
                        y: modelData.y * board.unitY
                        width: modelData.w * board.unitX
                        height: modelData.h * board.unitY
                        keyData: modelData
                        current: window.currentKeyId === modelData.id
                        flash: window.flashKeyId === modelData.id
                        held: window.auxHeldId === modelData.id
                        dimmed: !KeyboardBridge.inputEnabled
                    }
                }

                Canvas {
                    id: traceCanvas
                    anchors.fill: parent
                    visible: KeyboardBridge.traceVisible
                    onPaint: {
                        const ctx = getContext("2d")
                        ctx.clearRect(0, 0, width, height)
                        const pts = window.tracePoints
                        if (pts.length < 2)
                            return
                        ctx.lineCap = "round"
                        ctx.lineJoin = "round"
                        ctx.lineWidth = Math.max(3, board.unitY * 0.09)
                        for (let i = 1; i < pts.length; ++i) {
                            const age = i / pts.length
                            ctx.strokeStyle = window.inCancelZone
                                ? "rgba(255,123,114," + (0.15 + 0.75 * age) + ")"
                                : "rgba(255,209,102," + (0.15 + 0.75 * age) + ")"
                            ctx.beginPath()
                            ctx.moveTo(pts[i - 1].x * board.unitX,
                                       pts[i - 1].y * board.unitY)
                            ctx.lineTo(pts[i].x * board.unitX,
                                       pts[i].y * board.unitY)
                            ctx.stroke()
                        }
                    }
                }

                // Touch: first finger wins; later fingers (and very large
                // contacts, e.g. palm) are ignored until they lift.
                MultiPointTouchArea {
                    z: 2
                    anchors.fill: parent
                    minimumTouchPoints: 1
                    maximumTouchPoints: 5
                    mouseEnabled: false
                    onPressed: function(points) {
                        for (let i = 0; i < points.length; ++i) {
                            const p = points[i]
                            const palm = p.ellipseDiameters.width
                                         > board.unitX * 2.4
                            if (palm) {
                                if (window.ignoredTouchIds.indexOf(p.pointId) < 0)
                                    window.ignoredTouchIds.push(p.pointId)
                                continue
                            }
                            if (window.activeTouchId !== -1)
                                continue
                            if (window.pointerPress(board.toBoardX(p.x),
                                                    board.toBoardY(p.y),
                                                    "touch"))
                                window.activeTouchId = p.pointId
                        }
                    }
                    onUpdated: function(points) {
                        for (let i = 0; i < points.length; ++i) {
                            const p = points[i]
                            if (p.pointId === window.activeTouchId)
                                window.pointerMove(board.toBoardX(p.x),
                                                   board.toBoardY(p.y),
                                                   "touch")
                        }
                    }
                    onReleased: function(points) {
                        for (let i = 0; i < points.length; ++i) {
                            const p = points[i]
                            const idx = window.ignoredTouchIds.indexOf(p.pointId)
                            if (idx >= 0)
                                window.ignoredTouchIds.splice(idx, 1)
                            if (p.pointId === window.activeTouchId) {
                                window.pointerRelease(board.toBoardX(p.x),
                                                      board.toBoardY(p.y),
                                                      "touch", false)
                                window.activeTouchId = -1
                            }
                        }
                    }
                    onCanceled: function(points) {
                        for (let i = 0; i < points.length; ++i) {
                            const p = points[i]
                            const idx = window.ignoredTouchIds.indexOf(p.pointId)
                            if (idx >= 0)
                                window.ignoredTouchIds.splice(idx, 1)
                            if (p.pointId === window.activeTouchId) {
                                window.pointerRelease(board.toBoardX(p.x),
                                                      board.toBoardY(p.y),
                                                      "touch", true)
                                window.activeTouchId = -1
                            }
                        }
                    }
                }

                // Mouse and pen. Touch also synthesizes mouse events, but
                // pointerPress() rejects a second active pointer, so the
                // synthesized press is ignored while a touch trace runs
                // (and vice versa).
                MouseArea {
                    z: 1
                    anchors.fill: parent
                    preventStealing: true
                    onPressed: function(mouse) {
                        window.pointerPress(board.toBoardX(mouse.x),
                                            board.toBoardY(mouse.y), "mouse")
                    }
                    onPositionChanged: function(mouse) {
                        if (pressed)
                            window.pointerMove(board.toBoardX(mouse.x),
                                               board.toBoardY(mouse.y),
                                               "mouse")
                    }
                    onReleased: function(mouse) {
                        window.pointerRelease(board.toBoardX(mouse.x),
                                              board.toBoardY(mouse.y),
                                              "mouse", false)
                    }
                    onCanceled: {
                        window.pointerRelease(window.lastBoardX,
                                              window.lastBoardY,
                                              "mouse", true)
                    }
                }

                // Symbol layer covers the top three rows; the bottom aux
                // row (英数/かな, 変換/空白, 確定/改行) stays usable.
                Item {
                    id: symbolLayer
                    z: 3
                    anchors.top: parent.top
                    anchors.left: parent.left
                    anchors.right: parent.right
                    height: board.unitY * 3
                    visible: window.symbols
                    // Block presses from falling through to the board.
                    MouseArea { anchors.fill: parent }
                    GridLayout {
                        anchors.fill: parent
                        columns: 10
                        rowSpacing: 4
                        columnSpacing: 4
                        Repeater {
                            model: window.symbolKeys
                            delegate: Button {
                                required property var modelData
                                Layout.fillWidth: true
                                Layout.fillHeight: true
                                text: modelData.label
                                font.pixelSize: Math.max(
                                    12, board.unitY * 0.34)
                                Accessible.name: modelData.label
                                onClicked: {
                                    if (modelData.action === "back") {
                                        window.symbols = false
                                    } else if (modelData.action === "backspace") {
                                        // press handler sends the delete
                                    } else if (!KeyboardBridge.inputEnabled) {
                                        window.showMessage(
                                            "入力バックエンドが利用できません")
                                    } else {
                                        window.clearPreview()
                                        KeyboardBridge.typeText(modelData.value)
                                    }
                                }
                                onPressed: {
                                    if (modelData.action === "backspace") {
                                        if (KeyboardBridge.inputEnabled)
                                            KeyboardBridge.pressBackspace()
                                        else
                                            window.showMessage(
                                                "入力バックエンドが利用できません")
                                    }
                                }
                                onReleased: {
                                    if (modelData.action === "backspace")
                                        KeyboardBridge.releaseBackspace()
                                }
                                onCanceled: {
                                    if (modelData.action === "backspace")
                                        KeyboardBridge.releaseBackspace()
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
