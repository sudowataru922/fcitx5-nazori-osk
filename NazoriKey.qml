import QtQuick

// One key on the board. Purely visual: all pointer handling lives in
// main.qml's board area so a trace can cross keys without each key
// grabbing the pointer. Geometry comes from NazoriLogic.KEYS (normalized
// key units) scaled by the board; this component just fills its rect.
Item {
    id: root
    property var keyData: null
    // Pointer is currently over this key.
    property bool current: false
    // Just confirmed by the decoder (brief flash).
    property bool flash: false
    // Auxiliary key currently held down.
    property bool held: false
    property bool dimmed: false

    readonly property bool isLetter: keyData !== null && keyData.type === "letter"

    Accessible.role: Accessible.Button
    Accessible.name: keyData ? keyData.accessibleName : ""
    Accessible.description: isLetter
        ? "タップ、またはなぞって入力"
        : "タップして操作"

    Rectangle {
        anchors.fill: parent
        radius: Math.min(12, root.height * 0.18)
        color: root.flash ? "#6b5a1e"
             : root.current || root.held ? "#4b67a3"
             : root.isLetter ? "#292e3d" : "#222938"
        border.color: root.flash ? "#ffd166"
                    : root.current || root.held ? "#91b8ff" : "#454d60"
        border.width: root.flash || root.current || root.held ? 2 : 1
        opacity: root.dimmed ? 0.45 : 1
    }
    Text {
        anchors.centerIn: parent
        width: parent.width - 6
        horizontalAlignment: Text.AlignHCenter
        wrapMode: Text.Wrap
        text: root.keyData ? root.keyData.label : ""
        color: root.flash ? "#ffd166" : "white"
        font.pixelSize: Math.max(11, root.height *
                                 (root.isLetter ? 0.44 : 0.30))
        font.bold: true
        opacity: root.dimmed ? 0.45 : 1
    }
}
