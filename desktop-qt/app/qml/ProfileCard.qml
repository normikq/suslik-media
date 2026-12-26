import QtQuick
import QtQuick.Controls as Controls

// Профиль медиатеки и выход из аккаунта.
Item {
    id: card
    property real expansion: 1
    property real labelOpacity: 1
    signal logout()
    implicitHeight: 96 - 36 * expansion
    clip: true

    Avatar {
        id: avatar
        x: 11 - 3 * card.expansion
        y: 9 + 5 * card.expansion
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
            border { color: "#101218"; width: 2 }
        }
    }

    Column {
        opacity: card.labelOpacity
        visible: opacity > 0
        x: avatar.x + avatar.width + 9
        width: Math.max(0, out.x - x - 8)
        spacing: 2
        anchors.verticalCenter: avatar.verticalCenter
        Text {
            width: parent.width
            text: lib.profileName
            color: Theme.text
            font.family: Theme.onest; font.pixelSize: 13
            elide: Text.ElideRight
        }
        Text {
            width: parent.width
            text: lib.profileNote
            visible: text.length > 0 && text !== lib.profileName
            color: Theme.muted
            font.family: Theme.onest; font.pixelSize: 11
            elide: Text.ElideRight
        }
    }

    Btn {
        id: out
        x: card.width - width - 10 + 6 * card.expansion
        y: 51 - 38 * card.expansion
        width: 32; height: 32
        hoverUp: 1
        Accessible.role: Accessible.Button
        Accessible.name: Ui.tx("library.vyyti")
        Accessible.onPressAction: card.logout()
        Controls.ToolTip.visible: hovered
        Controls.ToolTip.delay: 450
        Controls.ToolTip.text: Accessible.name
        Rectangle {
            anchors.fill: parent
            radius: 8
            color: out.hovered ? "#342129" : "#191C25"
            border.color: out.hovered ? "#60343F" : "#282B37"
        }
        Icon {
            anchors.centerIn: parent
            name: "logout"; size: 16
            color: out.hovered ? "#FF9DA8" : "#B9B9C9"
        }
        onClicked: card.logout()
    }
}
