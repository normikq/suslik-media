import QtQuick
import QtQuick.Controls as Controls

// Профиль медиатеки и выход из аккаунта.
Glass {
    id: card
    property real expansion: 1
    property real labelOpacity: 1
    property real expandedWidth: width
    signal logout()
    implicitHeight: 76 - 24 * expansion
    radius: 11
    clip: true

    Avatar {
        id: avatar
        x: 7 + 3 * card.expansion
        y: 9 + 2 * card.expansion
        size: 30
        url: lib.avatarUrl
        name: lib.profileName
        fallbackStart: "#30254A"
        fallbackEnd: "#514487"

        Rectangle {
            anchors.fill: parent
            radius: width / 2
            color: "transparent"
            border.color: "#8F7AC6"
        }
        Rectangle {
            visible: lib.authenticated === 1
            anchors { right: parent.right; bottom: parent.bottom }
            width: 9; height: width; radius: width / 2
            color: "#55C982"
            border { color: card.color; width: 2 }
        }
    }

    Item {
        id: labels
        opacity: card.labelOpacity
        visible: opacity > 0
        x: avatar.x + avatar.width + 9
        width: Math.max(0, out.x - x - 8)
        height: profileText.height
        anchors.verticalCenter: parent.verticalCenter
        clip: true
        Column {
            id: profileText
            width: Math.max(0, card.expandedWidth - 11 - out.width - 49 - 8)
            Text {
                width: parent.width
                text: lib.profileName
                color: Theme.text
                font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 13
                elide: Text.ElideRight
            }
            Text {
                width: parent.width
                text: lib.profileNote
                color: Theme.dim
                font.family: Theme.onest; font.pixelSize: 11
                elide: Text.ElideRight
            }
        }
    }

    Btn {
        id: out
        x: card.width - width - 9 - 2 * card.expansion
        y: 45 - 31 * card.expansion
        width: 25; height: 25
        hoverUp: 1
        Accessible.role: Accessible.Button
        Accessible.name: Ui.tx("library.vyyti")
        Accessible.onPressAction: card.logout()
        Controls.ToolTip.visible: hovered
        Controls.ToolTip.delay: 450
        Controls.ToolTip.text: Accessible.name
        Rectangle {
            anchors.fill: parent
            radius: 7
            color: out.hovered ? "#26FFFFFF" : "#0DFFFFFF"
            border.color: Theme.glassEdge
        }
        Icon { anchors.centerIn: parent; name: "logout"; size: 13; color: out.hovered ? "white" : "#B9B9C9" }
        onClicked: card.logout()
    }
}
