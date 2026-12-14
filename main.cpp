#include <QCoreApplication>
#include <QGuiApplication>
#include <QProcess>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQueue>
#include <QStandardPaths>
#include <QTimer>
#include <QVariant>
#include <QFile>
#include <QWindow>
#include <QLockFile>
#include <QSettings>
#include <QDir>
#include <linux/uinput.h>
#include <linux/input-event-codes.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <cstring>
#include <QEventLoop>
#include <QTextStream>
#include <QJsonObject>
#include <QUuid>
#include "kwinrule.h"
#include "tracelog.h"

// Kana Nazori: QWERTY glide/tracing OSK, a separate app from
// fcitx5-flick-osk. The input backend (uinput first, ydotool fallback)
// and the KWin keep-above rule handling are ported from that project;
// app id, settings, lock file and window class are this app's own so
// both OSKs can run at the same time. The tracing decoder lives in
// NazoriLogic.js; this bridge only sends key events and reports status.
// Input text and traces are never persisted or logged, except for the
// explicit opt-in trace recording (FR-14, see tracelog.h): off by
// default, never persisted as a setting, so every launch starts with
// recording disabled. Other saved state is window size and the UI
// preferences below.
class KeyboardBridge final : public QObject {
    Q_OBJECT
    Q_PROPERTY(QString statusText READ statusText NOTIFY statusChanged)
    Q_PROPERTY(bool inputEnabled READ inputEnabled NOTIFY statusChanged)
    // Persisted UI preferences (docs/02-specification.md section 8).
    // sensitivityPreset: careful|standard|fast
    // sendMode: immediate|standard|accuracy (pending-region size)
    Q_PROPERTY(QString sensitivityPreset READ sensitivityPreset
               WRITE setSensitivityPreset NOTIFY settingsChanged)
    Q_PROPERTY(QString sendMode READ sendMode WRITE setSendMode
               NOTIFY settingsChanged)
    Q_PROPERTY(bool traceVisible READ traceVisible WRITE setTraceVisible
               NOTIFY settingsChanged)
    // Opt-in trace recording (FR-14). Deliberately NOT a persisted
    // setting: it always starts off and must be enabled explicitly for
    // each session, so recording can never continue unnoticed across a
    // restart. traceRecordCount is the per-session sequence number.
    Q_PROPERTY(bool traceRecording READ traceRecording
               WRITE setTraceRecording NOTIFY traceRecordingChanged)
    Q_PROPERTY(QString traceLogPath READ traceLogPath CONSTANT)
    Q_PROPERTY(int traceRecordCount READ traceRecordCount
               NOTIFY traceRecordingChanged)
public:
    explicit KeyboardBridge(QObject *parent = nullptr) : QObject(parent) {
        m_repeat.setInterval(60);
        connect(&m_repeat, &QTimer::timeout, this, [this] { perform("KEY_BACKSPACE"); });
        QSettings settings(QStringLiteral("org.kana.Nazori"),
                           QStringLiteral("KanaNazori"));
        m_sensitivityPreset = validChoice(
            settings.value(QStringLiteral("ui/sensitivityPreset"),
                           QStringLiteral("standard")).toString(),
            {QStringLiteral("careful"), QStringLiteral("standard"),
             QStringLiteral("fast")},
            QStringLiteral("standard"));
        m_sendMode = validChoice(
            settings.value(QStringLiteral("ui/sendMode"),
                           QStringLiteral("standard")).toString(),
            {QStringLiteral("immediate"), QStringLiteral("standard"),
             QStringLiteral("accuracy")},
            QStringLiteral("standard"));
        m_traceVisible = settings.value(QStringLiteral("ui/traceVisible"),
                                        true).toBool();
        if (openUinput()) m_backend = "uinput";
        else if (ydotoolAvailable()) m_backend = "ydotool";
        refreshStatus();
    }
    ~KeyboardBridge() override { releaseAll(); if (m_fd >= 0) { ioctl(m_fd, UI_DEV_DESTROY); close(m_fd); } }
    QString statusText() const { return m_status; }
    bool inputEnabled() const { return !m_backend.isEmpty(); }
    QString sensitivityPreset() const { return m_sensitivityPreset; }
    QString sendMode() const { return m_sendMode; }
    bool traceVisible() const { return m_traceVisible; }
    bool traceRecording() const { return m_traceRecording; }
    QString traceLogPath() const { return TraceLog::defaultPath(); }
    int traceRecordCount() const { return m_traceRecordCount; }
    void setTraceRecording(bool value) {
        if (value == m_traceRecording) return;
        m_traceRecording = value;
        if (value) {
            m_traceSessionId =
                QUuid::createUuid().toString(QUuid::WithoutBraces);
            m_traceRecordCount = 0;
            emit message(QStringLiteral(
                "軌跡記録を開始しました（ローカル保存のみ）: %1")
                             .arg(traceLogPath()));
        } else {
            m_traceSessionId.clear();
            emit message(QStringLiteral("軌跡記録を停止しました"));
        }
        emit traceRecordingChanged();
    }
    // Append one finished trace (built by QML) to the JSONL log.
    // Returns the per-session sequence number, or -1 when recording is
    // off or the write failed (recording then turns itself off rather
    // than pretending to record).
    Q_INVOKABLE int appendTraceRecord(const QVariantMap &record) {
        if (!m_traceRecording) return -1;
        const int sequence = m_traceRecordCount + 1;
        const TraceLog::AppendResult result = TraceLog::appendRecord(
            traceLogPath(), QJsonObject::fromVariantMap(record),
            m_traceSessionId, sequence);
        if (!result.ok) {
            m_traceRecording = false;
            m_traceSessionId.clear();
            emit traceRecordingChanged();
            emit message(QStringLiteral(
                "軌跡記録に失敗したため停止しました: %1").arg(result.error));
            return -1;
        }
        m_traceRecordCount = sequence;
        emit traceRecordingChanged();
        return sequence;
    }
    // Delete the trace log. Also stops recording, so a deleted log is
    // not silently recreated by the next trace.
    Q_INVOKABLE void deleteTraceLog() {
        const bool wasRecording = m_traceRecording;
        m_traceRecording = false;
        m_traceSessionId.clear();
        m_traceRecordCount = 0;
        QString error;
        bool existed = false;
        const bool ok = TraceLog::removeLog(traceLogPath(), &error, &existed);
        emit traceRecordingChanged();
        if (!ok)
            emit message(QStringLiteral("軌跡記録を削除できませんでした: %1")
                             .arg(error));
        else if (existed)
            emit message(wasRecording
                             ? QStringLiteral("軌跡記録を削除し、記録を停止しました")
                             : QStringLiteral("軌跡記録を削除しました"));
        else
            emit message(QStringLiteral("削除する軌跡記録はありません"));
    }
    void setSensitivityPreset(const QString &value) {
        const QString v = validChoice(
            value,
            {QStringLiteral("careful"), QStringLiteral("standard"),
             QStringLiteral("fast")},
            m_sensitivityPreset);
        if (v == m_sensitivityPreset) return;
        m_sensitivityPreset = v;
        saveSetting(QStringLiteral("ui/sensitivityPreset"), v);
        emit settingsChanged();
    }
    void setSendMode(const QString &value) {
        const QString v = validChoice(
            value,
            {QStringLiteral("immediate"), QStringLiteral("standard"),
             QStringLiteral("accuracy")},
            m_sendMode);
        if (v == m_sendMode) return;
        m_sendMode = v;
        saveSetting(QStringLiteral("ui/sendMode"), v);
        emit settingsChanged();
    }
    void setTraceVisible(bool value) {
        if (value == m_traceVisible) return;
        m_traceVisible = value;
        saveSetting(QStringLiteral("ui/traceVisible"), value);
        emit settingsChanged();
    }

    Q_INVOKABLE void checkStatus() { refreshStatus(); }
    // Manual (re-)registration of the KWin keep-above rule from the
    // header button. Explicit user action, so it runs regardless of
    // the auto-registration opt-outs below.
    Q_INVOKABLE void installKwinRule() { installKwinRuleInternal(true); }
    // Called once at startup, before the QML engine loads, so the rule
    // is in place before the window is first mapped. KDE sessions only;
    // KANA_NAZORI_NO_KWIN_RULE opts out. Once done (or when a matching
    // rule already exists, e.g. created manually), a settings flag
    // prevents re-adding a rule the user later deletes.
    void prepareKwinRuleAuto() {
        if (!KWinRule::isKdeSession())
            return;
        if (qEnvironmentVariableIsSet("KANA_NAZORI_NO_KWIN_RULE"))
            return;
        QSettings settings(QStringLiteral("org.kana.Nazori"),
                           QStringLiteral("KanaNazori"));
        if (settings.value(QStringLiteral("kwinRuleAutoDoneV2"), false).toBool())
            return;
        // Migration from the keep-above-only rule: if the old flag is set
        // but no keep-above rule exists, the user deleted it on purpose;
        // do not re-add, just mark the migration as handled.
        if (settings.value(QStringLiteral("kwinRuleAutoDone"), false).toBool()
            && !KWinRule::hasKeepAboveRule(KWinRule::defaultConfigPath(),
                                           QStringLiteral("kana-nazori"),
                                           QStringLiteral("なぞり入力"))) {
            settings.setValue(QStringLiteral("kwinRuleAutoDoneV2"), true);
            settings.sync();
            return;
        }
        installKwinRuleInternal(false);
    }
    // The auto-registration result is produced before QML connects to
    // message(); QML calls this on completion to display it.
    Q_INVOKABLE void flushPendingKwinMessage() {
        if (!m_pendingKwinMessage.isEmpty()) {
            emit message(m_pendingKwinMessage);
            m_pendingKwinMessage.clear();
        }
    }
    // Fresh Fcitx5 state check. Used to warn that romaji will go in as
    // plain letters when Fcitx5/Mozc is inactive.
    Q_INVOKABLE bool fcitxActive() { return fcitxState() == 2; }
    Q_INVOKABLE void typeText(const QString &text) {
        if (text.isEmpty()) return;
        for (QChar c : text) {
            const auto spec = asciiKey(c);
            if (spec.first < 0) { emit message("未対応の文字です"); return; }
            sendChord(spec.second ? KEY_LEFTSHIFT : 0, spec.first);
        }
    }
    Q_INVOKABLE void sendKey(const QString &name) {
        static const QHash<QString, int> keys = {
            {"KEY_BACKSPACE", KEY_BACKSPACE}, {"KEY_SPACE", KEY_SPACE}, {"KEY_ENTER", KEY_ENTER},
            {"KEY_TAB", KEY_TAB}, {"KEY_ESC", KEY_ESC}, {"KEY_DELETE", KEY_DELETE},
            {"KEY_LEFT", KEY_LEFT}, {"KEY_RIGHT", KEY_RIGHT}, {"KEY_UP", KEY_UP}, {"KEY_DOWN", KEY_DOWN},
            {"KEY_ZENKAKUHANKAKU", KEY_ZENKAKUHANKAKU}, {"KEY_HENKAN", KEY_HENKAN},
            {"KEY_MUHENKAN", KEY_MUHENKAN}, {"KEY_LEFTCTRL", KEY_LEFTCTRL}
        };
        if (name == "KEY_LEFTCTRL+KEY_SPACE") { sendChord(KEY_LEFTCTRL, KEY_SPACE); return; }
        auto it = keys.constFind(name);
        if (it == keys.cend()) { emit message("未対応のキーです"); return; }
        enqueueOrSend(it.value());
    }
    Q_INVOKABLE void pressBackspace() {
        perform("KEY_BACKSPACE");
        m_backspaceHeld = true;
        QTimer::singleShot(400, this, [this] { if (m_backspaceHeld) m_repeat.start(); });
    }
    Q_INVOKABLE void releaseBackspace() { m_backspaceHeld = false; m_repeat.stop(); }
    Q_INVOKABLE void releaseAll() {
        m_backspaceHeld = false;
        m_repeat.stop();
        if (m_fd >= 0) {
            const auto pressed = m_pressed.values();
            for (int key : pressed) writeEvent(EV_KEY, key, 0);
        }
    }
signals:
    void message(const QString &text);
    void statusChanged();
    void settingsChanged();
    void traceRecordingChanged();
private:
    void installKwinRuleInternal(bool manual) {
        const KWinRule::Result result = KWinRule::installKeepAboveRule(
            KWinRule::defaultConfigPath(), QStringLiteral("kana-nazori"),
            QStringLiteral("なぞり入力"));
        const auto report = [this, manual](const QString &text) {
            if (manual) emit message(text);
            else m_pendingKwinMessage = text;
        };
        if (!result.ok()) {
            report(QStringLiteral("KWinの最前面・フォーカスルールを登録できませんでした: %1")
                       .arg(result.error));
            return;
        }
        QSettings settings(QStringLiteral("org.kana.Nazori"),
                           QStringLiteral("KanaNazori"));
        settings.setValue(QStringLiteral("kwinRuleAutoDone"), true);
    settings.setValue(QStringLiteral("kwinRuleAutoDoneV2"), true);
        settings.sync();
        if (result.status == KWinRule::Status::AlreadyPresent) {
            if (manual)
                report(QStringLiteral("KWinの最前面・フォーカスルールは登録済みです"));
            return;
        }
        report(result.status == KWinRule::Status::Updated
                   ? QStringLiteral("KWinの最前面・フォーカスルールを更新しました")
                   : QStringLiteral("KWinに最前面・フォーカスルールを登録しました"));
        KWinRule::requestKWinReconfigure(this, [this](bool ok, const QString &) {
            if (!ok)
                emit message(QStringLiteral(
                    "ルールは登録しましたが、KWinへの再読み込み依頼に失敗しました。次回ログイン時に有効になります"));
        });
    }
    QString m_pendingKwinMessage;
    static bool ydotoolAvailable() {
        if (QStandardPaths::findExecutable("ydotool").isEmpty()) return false;
        QString socket = qEnvironmentVariable("YDOTOOL_SOCKET");
        if (socket.isEmpty()) {
            const QString runtime = qEnvironmentVariable("XDG_RUNTIME_DIR");
            socket = runtime.isEmpty() ? QDir::homePath() + "/.ydotool_socket" : runtime + "/.ydotool_socket";
        }
        struct stat info{};
        return ::stat(QFile::encodeName(socket).constData(), &info) == 0 && S_ISSOCK(info.st_mode);
    }
    static QPair<int,bool> asciiKey(QChar c) {
        ushort u = c.unicode();
        // evdev letter codes follow physical keyboard positions, not alphabetic order.
        static constexpr int letterCodes[] = {
            KEY_A, KEY_B, KEY_C, KEY_D, KEY_E, KEY_F, KEY_G, KEY_H, KEY_I, KEY_J,
            KEY_K, KEY_L, KEY_M, KEY_N, KEY_O, KEY_P, KEY_Q, KEY_R, KEY_S, KEY_T,
            KEY_U, KEY_V, KEY_W, KEY_X, KEY_Y, KEY_Z
        };
        if (u >= 'a' && u <= 'z') return {letterCodes[u-'a'], false};
        if (u >= 'A' && u <= 'Z') return {letterCodes[u-'A'], true};
        if (u >= '0' && u <= '9') return {u == '0' ? KEY_0 : KEY_1 + (u-'1'), false};
        switch (u) {
        case ' ': return {KEY_SPACE,false}; case '-': return {KEY_MINUS,false}; case ',': return {KEY_COMMA,false};
        case '.': return {KEY_DOT,false}; case '/': return {KEY_SLASH,false}; case ';': return {KEY_SEMICOLON,false};
        case '\'': return {KEY_APOSTROPHE,false}; case '[': return {KEY_LEFTBRACE,false}; case ']': return {KEY_RIGHTBRACE,false};
        case '\\': return {KEY_BACKSLASH,false}; case '`': return {KEY_GRAVE,false};
        case '!': return {KEY_1,true}; case '@': return {KEY_2,true}; case '#': return {KEY_3,true};
        case '$': return {KEY_4,true}; case '%': return {KEY_5,true}; case '^': return {KEY_6,true};
        case '&': return {KEY_7,true}; case '*': return {KEY_8,true}; case '(': return {KEY_9,true}; case ')': return {KEY_0,true};
        case '_': return {KEY_MINUS,true}; case '+': return {KEY_EQUAL,true}; case '{': return {KEY_LEFTBRACE,true};
        case '}': return {KEY_RIGHTBRACE,true}; case ':': return {KEY_SEMICOLON,true}; case '"': return {KEY_APOSTROPHE,true};
        case '<': return {KEY_COMMA,true}; case '>': return {KEY_DOT,true}; case '?': return {KEY_SLASH,true}; case '~': return {KEY_GRAVE,true};
        default: return {-1,false};
        }
    }
    bool openUinput() {
        m_fd = open("/dev/uinput", O_WRONLY | O_NONBLOCK | O_CLOEXEC);
        if (m_fd < 0) return false;
        ioctl(m_fd, UI_SET_EVBIT, EV_KEY);
        ioctl(m_fd, UI_SET_EVBIT, EV_SYN);
        for (int k = KEY_ESC; k <= KEY_MICMUTE; ++k) ioctl(m_fd, UI_SET_KEYBIT, k);
        uinput_setup setup{}; setup.id.bustype = BUS_USB; setup.id.vendor = 0x1209; setup.id.product = 0x9a27;
        std::strncpy(setup.name, "kana-nazori virtual keyboard", UINPUT_MAX_NAME_SIZE);
        if (ioctl(m_fd, UI_DEV_SETUP, &setup) < 0 || ioctl(m_fd, UI_DEV_CREATE) < 0) {
            close(m_fd); m_fd = -1; return false;
        }
        return true;
    }
    bool writeEvent(unsigned short type, unsigned short code, int value) {
        input_event ev{}; ev.type=type; ev.code=code; ev.value=value;
        if (write(m_fd, &ev, sizeof(ev)) != sizeof(ev)) return false;
        if (type == EV_KEY) {
            if (value) m_pressed.insert(code);
            else m_pressed.remove(code);
        }
        if (type != EV_SYN) { input_event syn{}; syn.type=EV_SYN; syn.code=SYN_REPORT; return write(m_fd,&syn,sizeof(syn)) == sizeof(syn); }
        return true;
    }
    bool uinputTap(int code, int modifier = 0) {
        bool ok = !modifier || writeEvent(EV_KEY, modifier, 1);
        if (ok) ok = writeEvent(EV_KEY, code, 1);
        if (m_pressed.contains(code)) ok = writeEvent(EV_KEY, code, 0) && ok;
        if (modifier && m_pressed.contains(modifier)) ok = writeEvent(EV_KEY, modifier, 0) && ok;
        return ok;
    }
    void sendChord(int modifier, int code) {
        if (m_backend == "uinput") { if (!uinputTap(code, modifier)) failBackend(); }
        else if (m_backend == "ydotool") {
            QStringList args{"key"};
            if (modifier) args << QString::number(modifier) + ":1";
            args << QString::number(code) + ":1" << QString::number(code) + ":0";
            if (modifier) args << QString::number(modifier) + ":0";
            enqueue(args);
        } else emit message("入力バックエンドが利用できません");
    }
    void enqueueOrSend(int code) {
        if (m_backend == "uinput") { if (!uinputTap(code)) failBackend(); }
        else if (m_backend == "ydotool") enqueue({"key", QString::number(code) + ":1", QString::number(code) + ":0"});
        else emit message("入力バックエンドが利用できません");
    }
    void perform(const QString &key) { sendKey(key); }
    void enqueue(const QStringList &args) {
        if (m_queue.size() >= 256) { emit message("入力が追いつきません"); return; }
        m_queue.enqueue(args);
        runNext();
    }
    void runNext() {
        if (m_running || m_queue.isEmpty()) return;
        m_running = true;
        m_process = new QProcess(this);
        m_process->setProgram(QStandardPaths::findExecutable("ydotool"));
        m_process->setArguments(m_queue.dequeue());
        connect(m_process, qOverload<int,QProcess::ExitStatus>(&QProcess::finished), this,
                [this](int code, QProcess::ExitStatus) {
            auto *p = m_process; m_process = nullptr; m_running = false;
            if (code != 0) emit message("入力に失敗しました。ydotoold と uinput の権限を確認してください。");
            p->deleteLater(); runNext();
        });
        connect(m_process, &QProcess::errorOccurred, this, [this](QProcess::ProcessError) {
            m_running=false; emit message("ydotool を起動できません"); if (m_process) m_process->deleteLater(); m_process=nullptr; runNext();
        });
        m_process->start(); QTimer::singleShot(2000, m_process, [this] { if (m_process && m_process->state()!=QProcess::NotRunning) m_process->kill(); });
    }
    void failBackend() { releaseAll(); m_backend.clear(); emit message("uinputへの送信に失敗しました。入力を停止しました。"); refreshStatus(); }
    // fcitx5-remote state: 2 = active, 0/1 = inactive, -1 = unknown.
    static int fcitxState() {
        const QString remote = QStandardPaths::findExecutable("fcitx5-remote");
        if (remote.isEmpty()) return -1;
        QProcess p; p.start(remote, {}); p.waitForFinished(500);
        if (p.exitStatus() != QProcess::NormalExit || p.exitCode() != 0) return -1;
        bool ok = false;
        const int state = QString::fromLocal8Bit(p.readAllStandardOutput()).trimmed().toInt(&ok);
        return ok ? state : -1;
    }
    void refreshStatus() {
        QString fcitx = "未起動";
        if (QStandardPaths::findExecutable("fcitx5-remote").size()) {
            QProcess p; p.start("fcitx5-remote", {"-n"}); p.waitForFinished(500);
            if (p.exitStatus()==QProcess::NormalExit && p.exitCode()==0) {
                QString im=QString::fromLocal8Bit(p.readAllStandardOutput()).trimmed();
                fcitx = QString("%1 (%2)").arg(im.isEmpty() ? "起動中" : im,
                                               fcitxState() == 2 ? "有効" : "無効");
            }
        }
        m_status = QString("入力: %1 / Fcitx5: %2").arg(m_backend.isEmpty() ? "利用不可" : m_backend, fcitx);
        if (m_backend.isEmpty()) m_status += "\n/dev/uinputの権限、またはydotooldの起動を確認してください。";
        emit statusChanged();
    }
    static QString validChoice(const QString &value,
                               const QStringList &choices,
                               const QString &fallback) {
        return choices.contains(value) ? value : fallback;
    }
    static void saveSetting(const QString &key, const QVariant &value) {
        QSettings settings(QStringLiteral("org.kana.Nazori"),
                           QStringLiteral("KanaNazori"));
        settings.setValue(key, value);
        settings.sync();
    }
    int m_fd=-1; QString m_backend, m_status; QSet<int> m_pressed; bool m_backspaceHeld=false;
    QString m_sensitivityPreset, m_sendMode; bool m_traceVisible=true;
    bool m_traceRecording=false; int m_traceRecordCount=0;
    QString m_traceSessionId;
    QQueue<QStringList> m_queue; bool m_running=false; QProcess *m_process=nullptr; QTimer m_repeat;
};

namespace {
// --install-kwin-rule: register the rule and exit, without opening the
// window or taking the single-instance lock (works while the app runs).
int installKwinRuleCli(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    app.setApplicationName("Kana Nazori");
    app.setOrganizationName("org.kana.Nazori");
    QTextStream out(stdout);
    QTextStream err(stderr);
    const KWinRule::Result result = KWinRule::installKeepAboveRule(
        KWinRule::defaultConfigPath(), QStringLiteral("kana-nazori"),
        QStringLiteral("なぞり入力"));
    if (!result.ok()) {
        err << "KWinの最前面・フォーカスルールを登録できませんでした: " << result.error << "\n";
        return 1;
    }
    QSettings settings(QStringLiteral("org.kana.Nazori"),
                       QStringLiteral("KanaNazori"));
    settings.setValue(QStringLiteral("kwinRuleAutoDone"), true);
    settings.setValue(QStringLiteral("kwinRuleAutoDoneV2"), true);
    settings.sync();
    if (result.status == KWinRule::Status::AlreadyPresent) {
        out << "KWinの最前面・フォーカスルールは登録済みです\n";
        return 0;
    }
    out << (result.status == KWinRule::Status::Updated
                ? "KWinの最前面・フォーカスルールを更新しました\n"
                : "KWinに最前面・フォーカスルールを登録しました\n");
    bool finished = false;
    bool reconfigured = false;
    QEventLoop loop;
    KWinRule::requestKWinReconfigure(&app, [&](bool ok, const QString &) {
        reconfigured = ok;
        finished = true;
        loop.quit();
    });
    if (!finished) {
        QTimer::singleShot(2500, &loop, &QEventLoop::quit);
        loop.exec();
    }
    if (!reconfigured)
        out << "KWinへの再読み込み依頼に失敗しました。次回ログイン時に有効になります\n";
    return 0;
}
} // namespace

int main(int argc, char *argv[]) {
    for (int i = 1; i < argc; ++i) {
        if (QString::fromLocal8Bit(argv[i])
            == QStringLiteral("--install-kwin-rule"))
            return installKwinRuleCli(argc, argv);
    }
    QGuiApplication app(argc, argv);
    app.setApplicationName("Kana Nazori");
    app.setOrganizationName("org.kana.Nazori");
    // Stable Wayland app_id / KWin window class, matching the installed
    // kana-nazori.desktop, so the keep-above rule can match this window.
    app.setDesktopFileName(QStringLiteral("kana-nazori"));
    QString runtime = QStandardPaths::writableLocation(QStandardPaths::RuntimeLocation);
    if (runtime.isEmpty()) runtime = QDir::tempPath();
    QLockFile instanceLock(runtime + "/kana-nazori.lock");
    if (!instanceLock.tryLock(0)) return 0;
    QSettings settings("org.kana.Nazori", "KanaNazori");
    KeyboardBridge bridge;
    bridge.prepareKwinRuleAuto();
    QQmlApplicationEngine engine;
    engine.rootContext()->setContextProperty("KeyboardBridge", &bridge);
    QObject::connect(&app, &QCoreApplication::aboutToQuit, &bridge, &KeyboardBridge::releaseAll);
    QObject::connect(&engine, &QQmlApplicationEngine::objectCreationFailed, &app, [] { QCoreApplication::exit(EXIT_FAILURE); }, Qt::QueuedConnection);
    engine.load(QUrl(QStringLiteral("qrc:/qt/qml/KanaNazori/main.qml")));
    if (!engine.rootObjects().isEmpty()) {
        auto *window = qobject_cast<QWindow *>(engine.rootObjects().constFirst());
        if (window) {
            window->resize(settings.value("window/size", QSize(920,420)).toSize());
            const auto saveSize = [window, &settings] {
                settings.setValue("window/size", window->size());
            };
            QObject::connect(window, &QWindow::widthChanged, &app, saveSize);
            QObject::connect(window, &QWindow::heightChanged, &app, saveSize);
            // Bring to front on startup without requestActivate(), which
            // would steal focus from the target app. The stays-on-top flag
            // is set in QML; KWin on Wayland ignores it, so the
            // auto-registered KWin keep-above rule does the real work.
            window->show();
            window->raise();
        }
    }
    QObject::connect(&app, &QCoreApplication::aboutToQuit, &app, [&settings] { settings.sync(); });
    return app.exec();
}
#include "main.moc"
