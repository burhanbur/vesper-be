import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAPIRegistry, OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { Prisma, type PrismaClient } from '../../src/generated/prisma/client.js';
import { PrismaTransferRepository } from '../../src/modules/transfers/transfer.repository.js';
import { CreateTransferSchema } from '../../src/modules/transfers/transfer.schema.js';
import { PushItemSchema } from '../../src/modules/sync/sync.schema.js';
import { registerSyncOpenApi } from '../../src/modules/sync/sync.openapi.js';

const ledger = vi.hoisted(() => ({ lock: vi.fn(), recompute: vi.fn() }));
vi.mock('../../src/modules/transactions/ledger.js', () => ({
  lockLedgerAccounts: ledger.lock,
  recomputeLedgerBalances: ledger.recompute,
}));
const uuid = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const actor = uuid(1);
const id = uuid(2);
const payload = {
  from_account_id: uuid(3),
  to_account_id: uuid(4),
  from_transaction_id: uuid(5),
  to_transaction_id: uuid(6),
  amount: '12.30',
  transacted_at: '2026-10-15T10:00:00.000Z',
  description: null,
};
const command = {
  entity_type: 'transfers',
  entity_id: id,
  client_version: '0',
  operation: 'CREATE',
  payload,
};
function harness() {
  const tx = {
    transfer: {
      findUnique: vi.fn(),
      create: vi.fn(async ({ data }: { data: Prisma.TransferUncheckedCreateInput }) => data),
      update: vi.fn(async ({ data }: { data: Prisma.TransferUncheckedUpdateInput }) => ({ ...persisted(), ...data })),
    },
    transaction: {
      createMany: vi.fn().mockResolvedValue({ count: 2 }),
      update: vi.fn(async ({ data }: { data: Prisma.TransactionUncheckedUpdateInput }) => data),
    },
    accountType: {
      findFirst: vi.fn().mockResolvedValue({ id: uuid(99), userId: actor, category: 'CASH' }),
    },
    category: {
      findFirst: vi.fn().mockResolvedValue({ id: uuid(88), userId: actor, name: 'Biaya Admin', type: 'EXPENSE' }),
      create: vi.fn(async ({ data }: { data: { id: string } }) => data),
    },
  };
  // Database-free boundary; the real repository still owns a single transaction callback.
  const transaction = vi.fn(async (fn: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
    fn(tx as unknown as Prisma.TransactionClient),
  );
  const repository = new PrismaTransferRepository({
    $transaction: transaction,
  } as unknown as PrismaClient);
  ledger.lock.mockResolvedValue([
    { id: payload.from_account_id, currency: 'IDR' },
    { id: payload.to_account_id, currency: 'IDR' },
  ]);
  ledger.recompute.mockResolvedValue(undefined);
  return { tx, transaction, repository };
}
function persisted() {
  const now = new Date();
  return {
    id,
    createdBy: actor,
    updatedBy: actor,
    deletedBy: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null as Date | null,
    version: 1n,
    fromAccountId: payload.from_account_id,
    toAccountId: payload.to_account_id,
    amount: new Prisma.Decimal(payload.amount),
    transactedAt: new Date(payload.transacted_at),
    description: null,
    transactions: [
      {
        id: payload.from_transaction_id,
        accountId: payload.from_account_id,
        amount: new Prisma.Decimal('-12.30'),
      },
      {
        id: payload.to_transaction_id,
        accountId: payload.to_account_id,
        amount: new Prisma.Decimal('12.30'),
      },
    ].map((row) => ({
      ...row,
      type: 'TRANSFER',
      categoryId: null,
      deletedAt: null as Date | null,
      transferId: id,
      transactedAt: new Date(payload.transacted_at),
      description: null,
      createdBy: actor,
    })),
  };
}
beforeEach(() => vi.resetAllMocks());
describe('offline atomic transfer commands', () => {
  it('accepts valid commands and rejects invalid identities, versions and manual ledger writes', () => {
    expect(PushItemSchema.safeParse(command).success).toBe(true);
    expect(PushItemSchema.safeParse({ ...command, operation: 'UPDATE', client_version: '1' }).success).toBe(true);
    expect(PushItemSchema.safeParse({ ...command, operation: 'DELETE', client_version: '1', payload: null }).success).toBe(true);
    for (const change of [
      { client_version: '1' }, // CREATE with version != 0
      { payload: { ...payload, to_account_id: payload.from_account_id } },
      { payload: { ...payload, to_transaction_id: payload.from_transaction_id } },
      { payload: { ...payload, from_transaction_id: id } },
      { payload: { ...payload, amount: '0' } },
    ])
      expect(PushItemSchema.safeParse({ ...command, ...change }).success).toBe(false);
    expect(PushItemSchema.safeParse({ ...command, entity_type: 'transactions' }).success).toBe(
      false,
    );
  });
  it('writes one parent and exactly two signed client-ID legs, then recomputes balances in one transaction', async () => {
    const { tx, transaction, repository } = harness();
    await repository.createOffline(actor, id, payload);
    expect(transaction).toHaveBeenCalledOnce();
    expect(ledger.lock).toHaveBeenCalledWith(expect.anything(), actor, [
      payload.from_account_id,
      payload.to_account_id,
    ]);
    expect(tx.transfer.create).toHaveBeenCalledOnce();
    const data = tx.transaction.createMany.mock.calls[0]?.[0] as {
      data: Prisma.TransactionCreateManyInput[];
    };
    expect(
      data.data.map((row) => [
        row.id,
        row.accountId,
        new Prisma.Decimal(row.amount as Prisma.Decimal).toString(),
      ]),
    ).toEqual([
      [payload.from_transaction_id, payload.from_account_id, '-12.3'],
      [payload.to_transaction_id, payload.to_account_id, '12.3'],
    ]);
    expect(
      data.data.every(
        (row) => row.transferId === id && row.type === 'TRANSFER' && row.categoryId === null,
      ),
    ).toBe(true);
    expect(ledger.recompute).toHaveBeenCalledOnce();
  });
  it('replays persisted commands without writes or balance/version bumps, including equivalent decimals', async () => {
    const { tx, repository } = harness();
    tx.transfer.findUnique.mockResolvedValue(persisted());
    await expect(
      repository.createOffline(actor, id, { ...payload, amount: '12.3' }),
    ).resolves.toMatchObject({
      id,
      fromTransactionId: payload.from_transaction_id,
      toTransactionId: payload.to_transaction_id,
    });
    expect(tx.transfer.create).not.toHaveBeenCalled();
    expect(tx.transaction.createMany).not.toHaveBeenCalled();
    expect(ledger.recompute).not.toHaveBeenCalled();
  });
  it.each(['actor', 'amount', 'deleted', 'missing leg', 'wrong sign', 'different leg ID'])(
    'rejects %s collisions without returning foreign data',
    async (scenario) => {
      const { tx, repository } = harness();
      const record = persisted();
      if (scenario === 'actor') record.createdBy = uuid(9);
      if (scenario === 'amount') record.amount = new Prisma.Decimal('99');
      if (scenario === 'deleted') Object.assign(record, { deletedAt: new Date() });
      if (scenario === 'missing leg') record.transactions.pop();
      if (scenario === 'wrong sign')
        Object.assign(record.transactions[0] ?? {}, { amount: new Prisma.Decimal('12.30') });
      if (scenario === 'different leg ID')
        Object.assign(record.transactions[0] ?? {}, { id: uuid(9) });
      tx.transfer.findUnique.mockResolvedValue(record);
      await expect(repository.createOffline(actor, id, payload)).rejects.toMatchObject({
        statusCode: 409,
        code: 'TRANSFER_COMMAND_CONFLICT',
      });
      expect(tx.transfer.create).not.toHaveBeenCalled();
      expect(ledger.recompute).not.toHaveBeenCalled();
    },
  );
  it('requires current account access even for replay', async () => {
    const { tx, repository } = harness();
    ledger.lock.mockRejectedValue(new Error('Access revoked'));
    await expect(repository.createOffline(actor, id, payload)).rejects.toThrow('Access revoked');
    expect(tx.transfer.findUnique).not.toHaveBeenCalled();
    expect(tx.transfer.create).not.toHaveBeenCalled();
  });
  it('propagates ledger insert and balance failures through the transaction for rollback', async () => {
    for (const stage of ['insert', 'balance']) {
      const { tx, repository } = harness();
      if (stage === 'insert') tx.transaction.createMany.mockRejectedValue(new Error(stage));
      else ledger.recompute.mockRejectedValue(new Error(stage));
      await expect(repository.createOffline(actor, id, payload)).rejects.toThrow(stage);
      if (stage === 'insert') expect(ledger.recompute).not.toHaveBeenCalled();
      vi.resetAllMocks();
    }
  });
  it('updates an existing transfer and both transaction legs, then recomputes balances', async () => {
    const { tx, repository } = harness();
    tx.transfer.findUnique.mockResolvedValue(persisted());
    const newPayload = { ...payload, amount: '25.00', description: 'Updated' };
    const res = await repository.updateOffline(actor, id, '1', newPayload);
    expect(tx.transfer.update).toHaveBeenCalledOnce();
    expect(tx.transaction.update).toHaveBeenCalledTimes(2);
    expect(ledger.recompute).toHaveBeenCalledOnce();
    expect(res).toMatchObject({
      id,
      fromTransactionId: payload.from_transaction_id,
      toTransactionId: payload.to_transaction_id,
    });
  });
  it('replays identical update without extra writes', async () => {
    const { tx, repository } = harness();
    tx.transfer.findUnique.mockResolvedValue(persisted());
    const res = await repository.updateOffline(actor, id, '1', payload);
    expect(tx.transfer.update).not.toHaveBeenCalled();
    expect(tx.transaction.update).not.toHaveBeenCalled();
    expect(ledger.recompute).not.toHaveBeenCalled();
    expect(res.id).toBe(id);
  });
  it('rejects update with stale client_version', async () => {
    const { tx, repository } = harness();
    const record = persisted();
    record.version = 2n;
    tx.transfer.findUnique.mockResolvedValue(record);
    await expect(
      repository.updateOffline(actor, id, '1', { ...payload, amount: '50.00' }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'TRANSFER_VERSION_CONFLICT',
    });
  });
  it('soft deletes a transfer and its legs, then recomputes balances', async () => {
    const { tx, repository } = harness();
    tx.transfer.findUnique.mockResolvedValue(persisted());
    const res = await repository.deleteOffline(actor, id, '1');
    expect(tx.transfer.update).toHaveBeenCalledOnce();
    const deleteUpdateArg = tx.transfer.update.mock.calls[0]?.[0] as
      | { data?: { deletedBy?: string } }
      | undefined;
    expect(deleteUpdateArg?.data?.deletedBy).toBe(actor);
    expect(tx.transaction.update).toHaveBeenCalledTimes(2);
    expect(ledger.recompute).toHaveBeenCalledOnce();
    expect(res.id).toBe(id);
  });
  it('replays delete idempotently if already deleted', async () => {
    const { tx, repository } = harness();
    const record = persisted();
    record.deletedAt = new Date();
    tx.transfer.findUnique.mockResolvedValue(record);
    const res = await repository.deleteOffline(actor, id, '1');
    expect(tx.transfer.update).not.toHaveBeenCalled();
    expect(tx.transaction.update).not.toHaveBeenCalled();
    expect(res.id).toBe(id);
  });
  it('generates OpenAPI for the additive command contract', () => {
    const registry = new OpenAPIRegistry();
    registerSyncOpenApi(registry);
    const document = new OpenApiGeneratorV31(registry.definitions).generateDocument({
      openapi: '3.1.0',
      info: { title: 'Test', version: '1' },
    });
    expect(JSON.stringify(document.components?.schemas?.SyncPushItem)).toContain(
      'from_transaction_id',
    );
  });
  it('supports optional transfer admin fee by creating an EXPENSE transaction atomically', async () => {
    const parsed = CreateTransferSchema.safeParse({
      from_account_id: payload.from_account_id,
      to_account_id: payload.to_account_id,
      amount: '500000.00',
      fee: '2500.00',
      transacted_at: payload.transacted_at,
      description: 'Top up e-wallet',
    });
    expect(parsed.success).toBe(true);
    expect(
      CreateTransferSchema.safeParse({
        from_account_id: payload.from_account_id,
        to_account_id: payload.to_account_id,
        amount: '500000.00',
        fee: '-100.00',
        transacted_at: payload.transacted_at,
      }).success,
    ).toBe(false);

    const { tx, repository } = harness();
    const record = await repository.create(actor, id, parsed.data!);
    expect(record.fee).toBe('2500.00');
    expect(record.feeTransactionId).toBeTruthy();

    const data = tx.transaction.createMany.mock.calls[0]?.[0] as {
      data: Prisma.TransactionCreateManyInput[];
    };
    expect(data.data).toHaveLength(3);
    expect(data.data[2]).toMatchObject({
      accountId: payload.from_account_id,
      categoryId: uuid(88),
      transferId: null,
      type: 'EXPENSE',
      description: 'Biaya admin: Top up e-wallet',
    });
    expect(new Prisma.Decimal(data.data[2]!.amount as Prisma.Decimal).toFixed(2)).toBe('2500.00');
    expect(ledger.recompute).toHaveBeenCalledOnce();
  });
  it('rejects invalid fee_category_id before creating transfer', async () => {
    const { tx, repository } = harness();
    tx.category.findFirst.mockResolvedValue(null);
    await expect(
      repository.create(actor, id, {
        from_account_id: payload.from_account_id,
        to_account_id: payload.to_account_id,
        amount: '500000.00',
        fee: '2500.00',
        fee_category_id: uuid(77),
        transacted_at: payload.transacted_at,
        description: null,
      }),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: 'TRANSFER_FEE_CATEGORY_INVALID',
    });
    expect(tx.transfer.create).not.toHaveBeenCalled();
    expect(tx.transaction.createMany).not.toHaveBeenCalled();
  });
});
