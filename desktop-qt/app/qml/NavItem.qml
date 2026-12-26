import QtQuick

// В свёрнутой панели значок центрируется, при раскрытии уступает место подписи.
Btn {
    id: n
    property string text
    property string icon
    property bool active: false
    property real labelOpacity: 1
    property real iconInset: 12
    property real expandedWidth: width
    property string note          // мелкая строка под названием («скоро», «вы в комнате»)
    property int badgeCount: 0
    property bool glowing: false  // постер только что прилетел сюда
    property real glow: glowing ? 1 : 0
    Behavior on glow { NumberAnimation { duration: 260 } }
    hoverUp: 1
    scale: 1 + 0.05 * glow
    implicitHeight: 36
    readonly property color fg: !enabled_ ? Theme.dim : active || hovered ? "#F5F5FA" : "#CACBD5"

    Rectangle {
        anchors.fill: parent
        radius: 8
        color: n.active ? "#232631" : n.hovered && n.enabled_ ? "#191C25" : "transparent"
    }
    Rectangle {
        visible: n.active
        x: 4
        anchors.verticalCenter: parent.verticalCenter
        width: 3; height: 20; radius: 1.5
        color: "#A18AEF"
    }
    Rectangle {
        anchors.fill: parent
        radius: 10
        color: Theme.accent
        opacity: 0.55 * n.glow
        visible: opacity > 0
    }
    Icon {
        id: ic
        x: n.iconInset
        anchors.verticalCenter: parent.verticalCenter
        name: n.icon; size: 18
        color: n.active && n.enabled_ ? Theme.accentHover : n.fg
    }
    Item {
        id: labels
        x: 41
        anchors.verticalCenter: parent.verticalCenter
        width: Math.max(0, parent.width - x - 8 - (badge.visible ? badge.width + 5 : 0))
        height: labelText.height
        opacity: n.labelOpacity
        visible: opacity > 0
        clip: true
        Column {
            id: labelText
            width: Math.max(0, n.expandedWidth - labels.x - 8 - (badge.visible ? badge.width + 5 : 0))
            Text {
                width: parent.width
                text: n.text
                color: n.fg
                font.family: Theme.onest
                font.weight: Font.Normal
                font.pixelSize: 13
                elide: Text.ElideRight
            }
            Text {
                visible: n.note !== ""
                width: parent.width
                text: n.note
                color: n.active ? "#C7FFFFFF" : Theme.dim
                font.family: Theme.onest; font.pixelSize: 11
                elide: Text.ElideRight
            }
        }
    }
    Rectangle {
        id: badge
        anchors { right: parent.right; rightMargin: 8; verticalCenter: parent.verticalCenter }
        visible: n.badgeCount > 0 && n.labelOpacity > 0
        opacity: n.labelOpacity
        width: Math.max(22, number.implicitWidth + 10)
        height: 20; radius: 6
        color: n.active ? "#41365F" : Theme.glassFill
        Text {
            id: number
            anchors.centerIn: parent
            text: n.badgeCount
            color: n.fg
            font.family: Theme.onest; font.pixelSize: 11; font.weight: Font.DemiBold
        }
    }
}
