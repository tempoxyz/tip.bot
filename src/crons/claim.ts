import { Address } from 'ox'
import * as Claim from '#/lib/claim.ts'
import * as DB from '#db/client.ts'

/**
 * Sweeps open claimable accounts: one whose member connected another wallet forwards its balance
 * there, and one whose pending-tip window ended refunds its tips to their senders, once each. Each account
 * waits 10 minutes between tries, so the ones it cannot sweep yet, or whose sweeps fail, don't hold
 * up the rest of the queue.
 */
export async function sweepClaimableAccounts(env: Env, _ctx?: ExecutionContext) {
  const db = DB.create(env.DB)
  const now = new Date()
  const rows = await db
    .selectFrom('claimable_account')
    .innerJoin(
      'provider_identity',
      'provider_identity.id',
      'claimable_account.provider_identity_id',
    )
    // The member's wallet, unless it is an account claimed on another chain, which is theirs only
    // on that chain.
    .leftJoin('account', (join) =>
      join
        .onRef('account.id', '=', 'provider_identity.account_id')
        .on((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('claimable_account as claimed')
                .select('claimed.id')
                .whereRef('claimed.account_id', '=', 'account.id')
                .whereRef('claimed.chain_id', '!=', 'claimable_account.chain_id'),
            ),
          ),
        ),
    )
    .select(['account.address as connected_address', 'claimable_account.id'])
    .where('claimable_account.claimed_at', 'is', null)
    .where('claimable_account.swept_at', 'is', null)
    .where(
      'claimable_account.tipped_at',
      '<=',
      new Date(now.getTime() - Claim.tipGraceMs).toISOString(),
    )
    // Another try holds the account until its lease ends.
    .where((eb) =>
      eb.or([
        eb('claimable_account.sweep_started_at', 'is', null),
        eb(
          'claimable_account.sweep_started_at',
          '<=',
          new Date(now.getTime() - Claim.sweepLeaseMs).toISOString(),
        ),
      ]),
    )
    .where((eb) =>
      eb.or([
        eb('claimable_account.sweep_attempted_at', 'is', null),
        eb(
          'claimable_account.sweep_attempted_at',
          '<=',
          new Date(now.getTime() - 10 * 60 * 1000).toISOString(), // 10 minutes
        ),
      ]),
    )
    // An account refunded already holds only funds from no tip, which wait for its member, until a
    // newer tip needs refunding.
    .where((eb) =>
      eb.or([
        eb('account.id', 'is not', null),
        eb.and([
          eb('claimable_account.expires_at', '<=', now.toISOString()),
          eb.or([
            eb('claimable_account.refunded_at', 'is', null),
            eb('claimable_account.tipped_at', '>', eb.ref('claimable_account.refunded_at')),
          ]),
        ]),
      ]),
    )
    // SQLite sorts accounts never tried first.
    .orderBy('claimable_account.sweep_attempted_at', 'asc')
    .orderBy('claimable_account.expires_at', 'asc')
    .limit(10)
    .execute()
  if (!rows.length) return
  await db
    .updateTable('claimable_account')
    .set({ sweep_attempted_at: now.toISOString() })
    .where(
      'id',
      'in',
      rows.map((row) => row.id),
    )
    .execute()
  await Promise.all(
    rows.map((row) =>
      Claim.sweep(
        env,
        db,
        row.connected_address
          ? { id: row.id, kind: 'forward', to: Address.checksum(row.connected_address) }
          : { id: row.id, kind: 'refund' },
      ).catch((error) => {
        console.error('Claimable account sweep failed:', row.id, error)
      }),
    ),
  )
}
