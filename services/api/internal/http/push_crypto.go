package http

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math/big"
	"time"
)

// pushRecordSize is the one record a push holds. Push services take 4096 bytes at most.
const pushRecordSize = 4096

// pushPaddedSize is what every notification is padded to, so the push service that carries
// it cannot tell a knock from a message, or a short message from a long one, by its length.
const pushPaddedSize = 2048

// pushEncrypt encrypts a notification for one browser (RFC 8291 and RFC 8188). Only that
// browser can open it: the push service between them carries bytes it cannot read.
func pushEncrypt(plaintext, browserKey, authSecret []byte, paddedSize int) ([]byte, error) {
	sender, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	return pushEncryptWith(sender, salt, plaintext, browserKey, authSecret, paddedSize)
}

func pushEncryptWith(sender *ecdh.PrivateKey, salt, plaintext, browserKey, authSecret []byte, paddedSize int) ([]byte, error) {
	browser, err := ecdh.P256().NewPublicKey(browserKey)
	if err != nil {
		return nil, err
	}
	shared, err := sender.ECDH(browser)
	if err != nil {
		return nil, err
	}
	senderKey := sender.PublicKey().Bytes()
	info := "WebPush: info\x00" + string(browserKey) + string(senderKey)
	keyMaterial, err := hkdf.Key(sha256.New, shared, authSecret, info, 32)
	if err != nil {
		return nil, err
	}
	key, err := hkdf.Key(sha256.New, keyMaterial, salt, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdf.Key(sha256.New, keyMaterial, salt, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	// 2 marks the last record; zeros after it are padding.
	record := append(append(make([]byte, 0, pushRecordSize), plaintext...), 2)
	for len(record) < paddedSize {
		record = append(record, 0)
	}
	if len(record)+gcm.Overhead() > pushRecordSize-86 {
		return nil, errors.New("push: notification too large")
	}
	body := append(make([]byte, 0, pushRecordSize), salt...)
	body = binary.BigEndian.AppendUint32(body, pushRecordSize)
	body = append(body, byte(len(senderKey)))
	body = append(body, senderKey...)
	return gcm.Seal(body, nonce, record, nil), nil
}

// pushSigner is the server's identity towards push services (VAPID, RFC 8292). A browser
// ties its subscription to the public half, so nobody else can send to it.
type pushSigner struct {
	key     *ecdsa.PrivateKey
	public  string
	contact string
}

func newPushSigner(raw []byte, contact string) (*pushSigner, error) {
	private, err := ecdh.P256().NewPrivateKey(raw)
	if err != nil {
		return nil, err
	}
	point := private.PublicKey().Bytes()
	key := &ecdsa.PrivateKey{D: new(big.Int).SetBytes(raw)}
	key.Curve = elliptic.P256()
	key.X, key.Y = new(big.Int).SetBytes(point[1:33]), new(big.Int).SetBytes(point[33:])
	return &pushSigner{key: key, public: base64.RawURLEncoding.EncodeToString(point), contact: contact}, nil
}

// authorization signs one request's Authorization header for the push service at origin.
func (p *pushSigner) authorization(origin string, now time.Time) (string, error) {
	claims, err := json.Marshal(map[string]any{"aud": origin, "exp": now.Add(12 * time.Hour).Unix(), "sub": p.contact})
	if err != nil {
		return "", err
	}
	encode := base64.RawURLEncoding.EncodeToString
	unsigned := encode([]byte(`{"typ":"JWT","alg":"ES256"}`)) + "." + encode(claims)
	digest := sha256.Sum256([]byte(unsigned))
	r, sValue, err := ecdsa.Sign(rand.Reader, p.key, digest[:])
	if err != nil {
		return "", err
	}
	signature := make([]byte, 64)
	r.FillBytes(signature[:32])
	sValue.FillBytes(signature[32:])
	return "vapid t=" + unsigned + "." + encode(signature) + ", k=" + p.public, nil
}
