import QtQuick

// Пункт боковой панели (Sidebar.kt: NavItem): значок на одном месте в обоих состояниях, подпись выезжает справа.
Btn {
    id: n
    property string text
    property string icon
    property bool iconFilled: false
    property bool featured: false
    property bool active: false
    property real labelOpacity: 1
    property real expandedWidth: width
    property string note          // мелкая строка под названием («скоро», «вы в комнате»)
    property int badgeCount: 0
    property bool glowing: false  // постер только что прилетел сюда
    property real glow: glowing ? 1 : 0
    Behavior on glow { NumberAnimation { duration: 260 } }
    hoverUp: 1
    scale: 1 + 0.05 * glow
    implicitHeight: 41
    readonly property color fg: !enabled_ ? Theme.dim : featured ? "#FFD691" : active ? "#E3D8FF" : hovered ? "white" : "#CACAD7"
    readonly property bool highlighted: active || featured

    Rectangle {
        anchors.fill: parent
        radius: 10
        color: n.hovered && n.enabled_ ? "#0FFFFFFF" : "transparent"
        Behavior on color { ColorAnimation { duration: 200 } }
    }

    Repeater {
        model: n.highlighted && !Theme.simple ? (n.featured ? 8 : 5) : 0
        delegate: Rectangle {
            required property int index
            readonly property int spread: index + 1
            x: -spread
            y: -spread + (n.featured ? 1 : 0)
            width: n.width + 2 * spread
            height: n.height + 2 * spread
            radius: (n.featured ? 12 : 10) + spread
            color: n.featured ? "#FFE098" : "#AD88FF"
            opacity: (n.featured ? 0.023 : 0.017) * (1 - index / 9)
        }
    }

    Rectangle {
        anchors.fill: parent
        visible: n.highlighted
        radius: n.featured ? 12 : 10
        gradient: Gradient {
            orientation: Gradient.Horizontal
            GradientStop { position: 0; color: n.featured ? "#C29B64" : "#AE97ED" }
            GradientStop { position: 1; color: n.featured ? "#514337" : "#353146" }
        }
        Rectangle {
            anchors.fill: parent
            anchors.margins: 1
            radius: parent.radius - 1
            gradient: Gradient {
                orientation: Gradient.Horizontal
                GradientStop { position: 0; color: n.featured ? (n.hovered ? "#45372C" : "#382E27") : "#2D263F" }
                GradientStop { position: 1; color: n.featured ? (n.hovered ? "#493B30" : "#3C322B") : "#252437" }
            }
        }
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
        x: 13
        anchors.verticalCenter: parent.verticalCenter
        name: n.icon; filled: n.iconFilled; size: n.featured ? 20 : 16
        color: n.active && n.enabled_ ? Theme.accentHover : n.fg
    }
    Item {
        id: labels
        x: n.featured ? 43 : 39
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
                font.weight: n.highlighted ? Font.DemiBold : Font.Normal
                font.pixelSize: 13
                elide: Text.ElideRight
            }
            Text {
                visible: n.note !== ""
                width: parent.width
                text: n.note
                color: n.featured ? "#C5AC91" : n.active ? "#C7FFFFFF" : Theme.dim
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
