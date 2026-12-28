#pragma once
#include <QString>
#include <sodium.h>

namespace suslik::app {
inline bool signedInstaller(const QByteArray &publicHex, const QString &name, const QString &version,
                            const QString &sha, const QString &signature) {
    const auto key = QByteArray::fromHex(publicHex);
    const auto sig = QByteArray::fromBase64(signature.toLatin1(), QByteArray::AbortOnBase64DecodingErrors);
    if (key.size() != crypto_sign_PUBLICKEYBYTES || sig.size() != crypto_sign_BYTES || sodium_init() < 0) return false;
    const auto message = "suslik-desktop-v1\n" + name.toUtf8() + '\n' + version.toUtf8() + '\n' + sha.toLatin1();
    auto bytes = [](const QByteArray &v) { return reinterpret_cast<const unsigned char *>(v.constData()); };
    return crypto_sign_verify_detached(bytes(sig), bytes(message), message.size(), bytes(key)) == 0;
}
} // namespace suslik::app
