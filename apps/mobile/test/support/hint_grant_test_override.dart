import 'package:flutter_riverpod/misc.dart';
import 'package:xiangqi_solver/core/network/dio_client.dart';
import 'package:xiangqi_solver/features/monetization/data/hint_grant_api.dart';
import 'package:xiangqi_solver/features/monetization/presentation/wallet_providers.dart';

/// A [HintGrantApi] that returns a fixed amount (or throws), or awaits a caller-
/// supplied [pending] future, without hitting the network — for any test that
/// reads `walletProvider` (its first-launch seed claims the install grant).
/// Nothing waits on the server unless [waiting] / [waitingPending] says so.
class FakeHintGrantApi extends HintGrantApi {
  FakeHintGrantApi({
    this.grant,
    this.error,
    this.pending,
    this.waiting,
    this.waitingError,
    this.waitingPending,
    this.ackError,
  }) : super(DioClient());

  final int? grant;
  final Object? error;

  /// When set, [claim] awaits this — lets a test interleave a credit (purchase/
  /// ad reward) while the install claim is still in flight.
  final Future<int>? pending;

  /// What [waitingGrant] answers (null: no grant save waiting).
  final HintGrantSave? waiting;

  /// When set, [waitingGrant] throws it (offline / server error).
  final Object? waitingError;

  /// When set, [waitingGrant] awaits this — lets a test credit mid-check.
  final Future<HintGrantSave?>? waitingPending;

  /// When set, [acknowledge] throws it (the acknowledgement is lost).
  final Object? ackError;

  /// How many times the app asked for a waiting grant.
  int waitingCalls = 0;

  /// The saves the app acknowledged, in order.
  final List<String> acknowledged = [];

  @override
  Future<int> claim() async {
    if (pending != null) return pending!;
    if (error != null) throw error!;
    return grant ?? 0;
  }

  @override
  Future<HintGrantSave?> waitingGrant() async {
    waitingCalls++;
    if (waitingPending != null) return waitingPending!;
    if (waitingError != null) throw waitingError!;
    return waiting;
  }

  @override
  Future<void> acknowledge(String setAt) async {
    if (ackError != null) throw ackError!;
    acknowledged.add(setAt);
  }
}

/// Override whose claim returns [grant] (no network).
Override hintGrantOverride({int grant = 10}) =>
    hintGrantApiProvider.overrideWithValue(FakeHintGrantApi(grant: grant));

/// Override whose claim THROWS, to exercise the offline (no-grant) path.
Override hintGrantOfflineOverride() => hintGrantApiProvider.overrideWithValue(
  FakeHintGrantApi(error: Exception('offline')),
);

/// Override whose claim awaits [pending], to exercise the in-flight-claim race.
Override hintGrantPendingOverride(Future<int> pending) =>
    hintGrantApiProvider.overrideWithValue(FakeHintGrantApi(pending: pending));
