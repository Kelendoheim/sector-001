"""Generates test/fixtures/cognito-srp-vectors.json from pycognito (pip install pycognito).
Deterministic (seeded). Run: python3 gen-srp-vectors.py > ../test/fixtures/cognito-srp-vectors.json
Each vector is the output of pycognito's AWSSRP.process_challenge for fixed small-a, challenge and clock."""
import base64, datetime, json, random
from unittest import mock
from pycognito import aws_srp
from pycognito.aws_srp import AWSSRP

rnd = random.Random(20261119)
vectors = []
pools = ["us-east-1_rjhNnZVAm", "eu-west-2_AbCdEfGhI"]
users = ["someone@example.invalid", "a1b2c3d4-0000-4000-8000-123456789abc", "Üser name+tag@example.invalid"]
pws = ["fake-password-123", "p@ss wörd/ü:colon", "x"]
fixed_times = [datetime.datetime(2026, 11, 5, 9, 3, 7), datetime.datetime(2026, 11, 19, 23, 59, 59), datetime.datetime(2027, 1, 31, 0, 0, 0), datetime.datetime(2026, 12, 25, 12, 30, 45)]
for i in range(24):
    pool = pools[i % 2]; user = users[i % 3]; pw = pws[(i // 3) % 3]
    srp = AWSSRP(username=user, password=pw, pool_id=pool, client_id="cid", client=mock.Mock())
    a = rnd.getrandbits(1024) | 1
    srp.small_a_value = a
    srp.large_a_value = srp.calculate_a()
    b_srv = rnd.getrandbits(3000) + 2
    big_b = pow(2, b_srv, srp.big_n)
    # salt: force edge cases (odd length, leading nibble >= 8)
    salt_hex = {0: "%x" % rnd.getrandbits(127), 1: "8" + "%x" % rnd.getrandbits(120), 2: "%x" % rnd.getrandbits(128)}[i % 3]
    secret = base64.b64encode(bytes(rnd.getrandbits(8) for _ in range(rnd.randint(40, 300)))).decode()
    t = fixed_times[i % 4]
    class FakeDT(datetime.datetime):
        @classmethod
        def utcnow(cls): return t
    with mock.patch.object(aws_srp.datetime, "datetime", FakeDT):
        resp = srp.process_challenge(
            {"USER_ID_FOR_SRP": user, "SALT": salt_hex, "SRP_B": "%x" % big_b, "SECRET_BLOCK": secret},
            {"USERNAME": user})
    vectors.append({"poolId": pool, "username": user, "password": pw, "smallA": "%x" % a, "largeA": "%x" % srp.large_a_value,
                    "saltHex": salt_hex, "srpBHex": "%x" % big_b, "secretBlock": secret, "nowIso": t.isoformat() + "Z",
                    "expect": resp})
print(json.dumps({"source": "pycognito " + __import__("importlib.metadata").metadata.version("pycognito"), "vectors": vectors}, indent=1))
