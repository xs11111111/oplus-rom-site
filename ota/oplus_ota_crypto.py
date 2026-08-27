# -*- coding: utf-8 -*-
"""OPLUS(OPPO/一加/真我) OTA 加密核心 —— 自包含实现。

移植自 mhmdeve/oplus_ota_finder（Android/Kotlin）与 realme-ota（R0rt1z2）：
  - AES-256-CTR（v2 协商接口）
  - AES-CTR（旧接口，伪 key + MD5(key) 作 IV）
  - AES-ECB（RUI1 老接口）
  - RSA-OAEP(SHA-1) 保护协商 key
依赖：pycryptodome
"""

import hashlib
import string
from base64 import b64decode, b64encode
from random import randint, choices

from Crypto.Cipher import AES, PKCS1_OAEP
from Crypto.PublicKey import RSA
from Crypto.Util import Counter
from Crypto.Util.Padding import unpad, pad
from Crypto.Random import get_random_bytes

keys = [
    "oppo1997", "baed2017", "java7865", "231uiedn", "09e32ji6",
    "0oiu3jdy", "0pej387l", "2dkliuyt", "20odiuye", "87j3id7w",
]


def get_key(key):
    """旧接口伪 key -> 真实 key。"""
    return (keys[int(key[0])] + key[4:12]).encode("utf-8")


def get_random_key():
    return get_random_bytes(32)  # AES-256


def get_iv():
    return get_random_bytes(16)


def _aes_ctr(data, key, iv, mode):
    ctr = Counter.new(128, initial_value=int.from_bytes(iv, "big"))
    cipher = AES.new(key, AES.MODE_CTR, counter=ctr)
    return cipher.encrypt(data) if mode == "encrypt" else cipher.decrypt(data)


def enc_aes_ctr(data, key, iv):
    return _aes_ctr(data, key, iv, "encrypt")


def dec_aes_ctr(data, key, iv):
    return _aes_ctr(data, key, iv, "decrypt")


def _aes_ecb(data, key, mode):
    cipher = AES.new(key, AES.MODE_ECB)
    if mode == "encrypt":
        return cipher.encrypt(pad(data, AES.block_size))
    return unpad(cipher.decrypt(data), AES.block_size)


def enc_aes_ecb(data, key):
    return _aes_ecb(data, key, "encrypt")


def dec_aes_ecb(data, key):
    return _aes_ecb(data, key, "decrypt")


def encrypt_ctr_v2(data):
    """v2 协商接口：随机 key+iv，AES-CTR 加密。返回 (cipher_b64, key_b64, iv_b64)。"""
    key = get_random_key()
    iv = get_iv()
    encrypted = enc_aes_ctr(data.encode("utf-8"), key, iv)
    return (
        b64encode(encrypted).decode("utf-8"),
        b64encode(key).decode("utf-8"),
        b64encode(iv).decode("utf-8"),
    )


def decrypt_ctr_v2(data, key, iv):
    return dec_aes_ctr(
        b64decode(data.encode("utf-8")),
        b64decode(key.encode("utf-8")),
        b64decode(iv.encode("utf-8")),
    )


def encrypt_ctr(buf):
    key_pseudo = str(randint(0, 9)) + "".join(choices(string.digits, k=14))
    key_real = get_key(key_pseudo)
    encrypted = enc_aes_ctr(buf.encode("utf-8"), key_real, hashlib.md5(key_real).digest())
    return b64encode(encrypted).decode("utf-8") + key_pseudo


def decrypt_ctr(buf):
    data = b64decode(buf[:-15])
    key_real = get_key(buf[-15:])
    decrypted = dec_aes_ctr(data, key_real, hashlib.md5(key_real).digest())
    return decrypted.decode("utf-8")


def encrypt_ecb(buf):
    key_pseudo = str(randint(0, 9)) + "".join(choices(string.ascii_letters + string.digits, k=14))
    key_real = get_key(key_pseudo)
    encrypted = enc_aes_ecb(buf.encode("utf-8"), key_real)
    return b64encode(encrypted).decode("utf-8") + key_pseudo


def decrypt_ecb(buf):
    data = b64decode(buf[:-15])
    key = get_key(buf[-15:])
    plain = dec_aes_ecb(data, key)
    return plain.decode("utf-8")


def sha256(data):
    return hashlib.sha256(data.encode("utf-8")).hexdigest().upper()


def generate_protected_key(key, pub_key_b64):
    """RSA-OAEP(SHA-1) 加密协商 key。"""
    public_key = RSA.import_key(b64decode(pub_key_b64.encode("utf-8")))
    cipher = PKCS1_OAEP.new(public_key)
    encrypted = cipher.encrypt(key.encode("utf-8"))
    return b64encode(encrypted).decode("utf-8")
