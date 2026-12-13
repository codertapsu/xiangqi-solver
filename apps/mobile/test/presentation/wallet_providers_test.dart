import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/misc.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:xiangqi_solver/features/monetization/data/billing_service.dart';
import 'package:xiangqi_solver/features/monetization/data/hint_grant_api.dart';
import 'package:xiangqi_solver/features/monetization/presentation/wallet_providers.dart';
import 'package:xiangqi_solver/features/solver/presentation/providers/solver_providers.dart';

import '../support/hint_grant_test_override.dart';
import '../support/remote_config_test_override.dart';

/// Billing that never touches platform channels, so the device-local wallet can
/// be tested in isolation (the real one wires up Google Play on init).
class _FakeBilling extends BillingService {
  @override
  Future<bool> init(Iterable<String> productIds) async => false;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  Future<ProviderContainer> boot({
    Map<String, Object> seed = const {},
    Override? remoteConfig,
    Override? hintGrant,
  }) async {
    SharedPreferences.setMockInitialValues(seed);
    final prefs = await SharedPreferences.getInstance();
    final container = ProviderContainer(
      overrides: [
        sharedPreferencesProvider.overrideWithValue(prefs),
        billingServiceProvider.overrideWithValue(_FakeBilling()),
        remoteConfig ?? remoteConfigTestOverride,
        hintGrant ?? hintGrantOverride(grant: 10),
      ],
    );
    addTearDown(container.dispose);
    return container;
  }

  test('seeds the backend install-grant amount on first launch', () async {
    final c = await boot(hintGrant: hintGrantOverride(grant: 1000));
    c.read(walletProvider); // construct → kicks off the async first-launch seed
    await pumpEventQueue();
    expect(c.read(walletProvider), 1000);
  });

  test('a returning device gets 0 (no re-grant on reinstall)', () async {
    final c = await boot(hintGrant: hintGrantOverride(grant: 0));
    c.read(walletProvider);
    await pumpEventQueue();
    expect(c.read(walletProvider), 0);
  });

  test('offline first launch banks nothing and stays unseeded (retries next launch)', () async {
    final c = await boot(hintGrant: hintGrantOfflineOverride());
    c.read(walletProvider);
    await pumpEventQueue();
    // No free hints banked offline (would let an airplane-mode reinstall farm),
    // and not marked seeded, so a later online launch re-claims.
    expect(c.read(walletProvider), 0);
    expect((await SharedPreferences.getInstance()).getBool('hints.seeded'), isNull);
  });

  test('a credit landing during the install claim is not clobbered by the seed', () async {
    final pending = Completer<int>();
    final c = await boot(hintGrant: hintGrantPendingOverride(pending.future));
    final w = c.read(walletProvider.notifier);
    await pumpEventQueue(); // _load suspends on the in-flight claim
    w.add(5); // a purchase / ad reward credits while the claim is still pending
    expect(c.read(walletProvider), 5);
    pending.complete(10); // claim resolves with a grant of 10
    await pumpEventQueue();
    expect(c.read(walletProvider), 15, reason: '10 granted + 5 credited mid-claim');
  });

  test('does not re-seed when already seeded (keeps the stored balance)', () async {
    final c = await boot(seed: {'hints.seeded': true, 'hints.balance': 2});
    expect(c.read(walletProvider), 2);
  });

  test('spend decrements and clamps at zero; canSpend tracks the balance', () async {
    final c = await boot(seed: {'hints.seeded': true, 'hints.balance': 1});
    final w = c.read(walletProvider.notifier);
    expect(w.canSpend(), isTrue);
    w.spend();
    expect(c.read(walletProvider), 0);
    expect(w.canSpend(), isFalse);
    w.spend(); // clamps — never goes negative
    expect(c.read(walletProvider), 0);
  });

  test('add credits hints', () async {
    final c = await boot(seed: {'hints.seeded': true, 'hints.balance': 0});
    c.read(walletProvider.notifier).add(5);
    expect(c.read(walletProvider), 5);
  });

  test('spendForOwnKey deducts exactly 1 per N analyses (divisor boundary)', () async {
    final c = await boot(seed: {'hints.seeded': true, 'hints.balance': 5});
    final w = c.read(walletProvider.notifier);
    // divisor 3: the first two are free, the third deducts 1.
    w.spendForOwnKey(3);
    expect(c.read(walletProvider), 5, reason: '1st of 3 → no deduct');
    w.spendForOwnKey(3);
    expect(c.read(walletProvider), 5, reason: '2nd of 3 → no deduct');
    w.spendForOwnKey(3);
    expect(c.read(walletProvider), 4, reason: '3rd of 3 → deduct 1');
    // The persisted counter reset, so the next two are free again.
    w.spendForOwnKey(3);
    w.spendForOwnKey(3);
    expect(c.read(walletProvider), 4);
    w.spendForOwnKey(3);
    expect(c.read(walletProvider), 3, reason: '6th call → second deduction');
  });

  test('spendForOwnKey with divisor <= 1 falls back to a full spend', () async {
    final c = await boot(seed: {'hints.seeded': true, 'hints.balance': 3});
    final w = c.read(walletProvider.notifier);
    w.spendForOwnKey(1);
    expect(c.read(walletProvider), 2);
    w.spendForOwnKey(0);
    expect(c.read(walletProvider), 1);
  });

  test('the own-key divisor counter persists (read back from storage each call)', () async {
    // Seed the counter mid-cycle: with divisor 3 and counter already at 2, the
    // very next own-key analysis should deduct.
    final c = await boot(seed: {
      'hints.seeded': true,
      'hints.balance': 5,
      'hints.ownKeyCounter': 2,
    });
    c.read(walletProvider.notifier).spendForOwnKey(3);
    expect(c.read(walletProvider), 4);
  });

  group('a Hint Grant saved on the server', () {
    const saved = HintGrantSave(hints: 40, setAt: '2026-12-13T08:00:00.000Z');
    const seeded = {'hints.seeded': true, 'hints.balance': 7};

    Future<(ProviderContainer, FakeHintGrantApi)> launch(
      FakeHintGrantApi api, {
      Map<String, Object> seed = seeded,
    }) async {
      final c = await boot(seed: seed, hintGrant: hintGrantApiProvider.overrideWithValue(api));
      c.read(walletProvider); // construct → load → the launch check
      await pumpEventQueue();
      return (c, api);
    }

    test('sets the balance to the granted amount at launch and acknowledges it', () async {
      final (c, api) = await launch(FakeHintGrantApi(waiting: saved));
      expect(c.read(walletProvider), 40, reason: 'replaces the 7 held before');
      expect(api.acknowledged, [saved.setAt]);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getInt('hints.balance'), 40);
      expect(prefs.getString('hints.grantApplied'), saved.setAt);
    });

    test('can lower the balance too (the grant is the balance, not a credit)', () async {
      final (c, _) = await launch(
        FakeHintGrantApi(waiting: const HintGrantSave(hints: 2, setAt: 'save-low')),
        seed: {'hints.seeded': true, 'hints.balance': 90},
      );
      expect(c.read(walletProvider), 2);
    });

    test('never applies the same save twice when its acknowledgement was lost', () async {
      final (c, api) = await launch(
        FakeHintGrantApi(waiting: saved),
        seed: {...seeded, 'hints.grantApplied': saved.setAt},
      );
      expect(c.read(walletProvider), 7, reason: 'already applied before: spends since then stay');
      expect(api.acknowledged, [saved.setAt], reason: 'but the server is told again');
    });

    test('applies a newer save of the same grant again', () async {
      final (c, _) = await launch(
        FakeHintGrantApi(waiting: const HintGrantSave(hints: 40, setAt: 'save-2')),
        seed: {...seeded, 'hints.grantApplied': 'save-1'},
      );
      expect(c.read(walletProvider), 40);
    });

    test('keeps a credit that landed while the check was in flight', () async {
      final answer = Completer<HintGrantSave?>();
      final api = FakeHintGrantApi(waitingPending: answer.future);
      final c = await boot(seed: seeded, hintGrant: hintGrantApiProvider.overrideWithValue(api));
      final w = c.read(walletProvider.notifier);
      await pumpEventQueue(); // the launch check is waiting for the server
      w.add(5); // a purchase lands meanwhile
      answer.complete(saved);
      await pumpEventQueue();
      expect(c.read(walletProvider), 45, reason: '40 granted + 5 bought while asking');
    });

    test('changes nothing when nothing waits, or the server cannot be reached', () async {
      final (quiet, quietApi) = await launch(FakeHintGrantApi());
      expect(quiet.read(walletProvider), 7);
      expect(quietApi.acknowledged, isEmpty);

      final (offline, offlineApi) = await launch(
        FakeHintGrantApi(waitingError: Exception('offline')),
      );
      expect(offline.read(walletProvider), 7);
      expect(offlineApi.waitingCalls, 1);
      // Failed, so coming back to the app asks again straight away.
      await offline.read(walletProvider.notifier).syncGrant();
      expect(offlineApi.waitingCalls, 2);
    });

    test('keeps the applied grant when only the acknowledgement fails', () async {
      final (c, api) = await launch(FakeHintGrantApi(waiting: saved, ackError: Exception('lost')));
      expect(c.read(walletProvider), 40);
      expect(api.acknowledged, isEmpty);
      expect((await SharedPreferences.getInstance()).getString('hints.grantApplied'), saved.setAt);
    });

    test('waits for the install claim before checking', () async {
      final api = FakeHintGrantApi(error: Exception('offline'), waiting: saved);
      final c = await boot(hintGrant: hintGrantApiProvider.overrideWithValue(api));
      c.read(walletProvider);
      await pumpEventQueue();
      expect(api.waitingCalls, 0, reason: 'unseeded: the claim decides the first balance');
      expect(c.read(walletProvider), 0);
    });

    test('asks again on resume only a few minutes after an answer', () async {
      final (c, api) = await launch(FakeHintGrantApi());
      expect(api.waitingCalls, 1);
      await c.read(walletProvider.notifier).syncGrant(); // an immediate resume
      expect(api.waitingCalls, 1);
    });
  });
}
