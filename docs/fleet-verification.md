# Fleet fencing and recovery verification

`pkg/fleet/model_tests.blood` runs 128 deterministic protocol schedules through an in-memory
S3 adapter. The model represents page bytes directly and uses production range selection
and ownership records. Smaller integration schedules run the production Bucket client,
ownership CAS, commit, takeover, adoption, LTX decoder and merger against the same adapter.
Its response bodies remain separate for parallel downloads. Each schedule starts with a
fresh bucket. No test uses an external server, random source, or real-time sleeps.

The reference model records the bytes of each successfully confirmed write separately
from the bucket. After every schedule step, reconstruction must preserve that entire
prefix, and the current epoch must equal the highest acquired epoch. The 128-schedule
model checks superseded-owner fencing with the model predicate after every step. The
integration schedules exercise the production `Fleet` ownership check on write, rejection,
and stale-owner steps. Every older live process must also have passed its local monotonic
read deadline before a later owner publishes. An upload finishing in an old epoch cannot
change the adopted epoch's page image. The test deliberately allows an old upload to
reach its old bucket prefix: uploading and confirming are different protocol steps.

The schedules cover partitions, lost replies after a successful CAS, competing CAS tokens,
clock jumps while monotonic time advances, delayed uploads, reconstruction after loss of
volatile state, and interrupted compaction. Compaction checks run before replacement
publication, after publication with both layouts present, and after each old segment is
deleted. A second set of seeded schedules compares full and incremental compactions
against an independent byte array, including database truncation and regrowth. The merged
header must retain the transaction watermark.

Peer tests cover delayed, duplicate, foreign, wrong-transaction and wrong-epoch votes,
the recovery fence, and every subset of five disks. Every winning confirmation set must
intersect every sufficient recovery set. Existing journal tests also verify that an
unfinished `writing` file is invisible and a damaged published journal file is rejected.

Run the model and targeted regressions with Blood 0.0.25 after `scripts/prepare.sh`:

```sh
BLOOD_NO_VERDICT_CACHE=1 blood test --engine native pkg/fleet pkg/ltx --show-output
```

The protocol and integration tests print their execution times. Compilation is outside those timers.
The tests are bounded executable checks, not an exhaustive proof of all executions.

## Audit findings

- The old merger selected the newest page frame without accounting for intervening
  truncations. Shrinking and then regrowing a database could resurrect erased bytes.
  The merger now limits every input by subsequent truncations and emits zero pages where
  an incremental compaction must erase an older database image.
- Eager reconstruction and merging did not check transaction continuity or consistent
  page sizes. Both now require adjacent ranges. Lazy reconstruction uses the same check.
- File reconstruction stopped at a valid trailer and silently accepted appended bytes.
  It now requires EOF after the trailer, including when extra bytes arrive in a later read.
- Eager takeover trusted the bucket key's range without comparing the downloaded header.
  It now rejects a sound file with a different range, as lazy takeover already does.
- The streaming decoder accepted a nonzero database checksum despite the format flag
  and the indexed reader rejecting it. Both readers now reject that unsupported field.
- Zero and reversed ranges could enter segment selection through filenames. The parser
  rejects those names, and selection terminates at the maximum transaction number
  without incrementing it past the integer limit.
- Ownership lookup and discovery compared different machines' wall clocks. A fast observer
  could take an object while the old leader's local read lease was still valid. They now
  observe an unchanged renewal for a full lease interval on the observer's monotonic clock.
  Expiry is charged at GET start, so an old reply delayed past a racing renewal cannot
  expire the renewed lease. Peer voting uses the resulting monotonic deadline too.
- Renewals now carry a monotonic generation, so wall-clock rollback cannot repeat a lease
  body. A node waiting across a migration registers a fresh name after deleting its
  temporary lease, preserving the rule that dead names never return. Damaged leases fail
  closed instead of being treated as missing. Deployment draining uses the same steady
  observation interval and request-start rule.

## Protocol assumptions

An object takeover first acquires its new epoch by CAS. It then recovers the previous
voters and copies the base before publishing an adopted owner. Recovery closes the old
epoch on enough voters to intersect every possible confirmation quorum. A delayed
acknowledgement cannot reopen that fence. The old epoch's files may still receive uploads
or compactions, but they cannot modify a later epoch's adopted prefix.

Lease renewal measures its deadline from before the bucket request. A successful answer
must pass the previous deadline check before replacing the held lease. An ambiguous
answer can update the CAS token but does not extend either deadline. Both monotonic and
wall-clock deadlines are checked; a backward wall-clock jump cannot extend the monotonic
deadline. Remote expiry never compares wall clocks. An observer waits `LEASE_MS` for an
unchanged generation while the writer relies on it for only `RELY_MS`. The monotonic
clocks must advance at comparable rates within that margin, and at least one of the
writer's clocks must advance during a pause. This does not establish safety when both
writer clocks stop or move backward indefinitely.

A new observer may need one lease interval to establish expiry. A missing lease after
graceful draining remains immediately usable for takeover. Old lease records remain
readable, but all live nodes must be upgraded for the clock-skew guarantee: older binaries
still make ownership decisions using wall time and do not emit unique renewal generations.

The existing `tests/fleet.py` paused-process test exercises the complete read path: a
read captures the old value, the owner is stopped past expiry, a second owner writes,
and the resumed process must neither return the old read nor dispatch queued reads.
The model's ownership check is a fencing check, not a replacement for that end-to-end test.

A peer acknowledgement follows file sync, rename and directory sync in `keep_file`.
Recovery requires a surviving quorum intersection or a drained receipt; it fails closed
when too few old disks answer. RPO=0 for successful confirmations depends on that durable
storage and recovery rule. The bounded simulator does not emulate storage hardware losing
an acknowledged sync or prove recovery after permanent loss of every confirming copy.
