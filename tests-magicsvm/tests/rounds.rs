//! End-to-end rounds on MagicSVM: the base layer and the ephemeral rollup in one
//! process. Setup and custody follow MagicBlock's binary-prediction test.

use {
    anchor_lang::{prelude::Pubkey, system_program, AccountDeserialize},
    magicsvm::{MagicSVM, TransactionTarget},
    session_keys::SessionTokenV2,
    solana_address::{address, Address},
    solana_clock::Clock,
    solana_instruction::{account_meta::AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_message::Message,
    solana_native_token::LAMPORTS_PER_SOL,
    solana_signer::Signer,
    solana_transaction::Transaction,
    std::path::PathBuf,
    swarm::{
        accounts, instruction, Ledger, Phase, Player, Round, Settings, ARENA_SEED, LEDGER_SEED, PLAYER_SEED, RING,
        ROUND_SEED,
    },
    swarm_math as math,
    test_utils::{as_address, as_pubkey, program_id_from_idl, send_ixs},
};

const ORACLE: Address = address!("PriCems5tHihc6UDXDjzjeawomAwBduWMGAi8ZUjppd");
const DLP: Address = address!("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
const ESPL: Address = address!("SPLxh1LVZzEkX99H6rqYizhytLWPZVV296zyYDPagv2");
const TOKEN: Address = address!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA: Address = address!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const COMPUTE: Address = address!("ComputeBudget111111111111111111111111111111");

const FEED_INIT: [u8; 8] = [68, 180, 81, 20, 102, 213, 145, 233];
const FEED_UPDATE: [u8; 8] = [28, 9, 93, 150, 86, 153, 188, 115];
const FEED_DELEGATE: [u8; 8] = [15, 179, 172, 145, 42, 73, 160, 241];
const FEED_PROVIDER: &str = "pyth-lazer";
const FEED_SYMBOL: &str = "6";

/// $120.00 at the oracle's 1e-8 scale.
const P: i64 = 12_000_000_000;
const ROUND_SECS: u32 = 20;
const LOCK_SECS: u32 = 5;
const SEED: u64 = 50_000_000;
const DEPOSIT: u64 = 20_000_000;
const VOL: u32 = 6_000;
const MINT_SIZE: u64 = 82;

// ---- addresses ------------------------------------------------------------------

fn program() -> Address {
    program_id_from_idl(env!("CARGO_MANIFEST_DIR"), "swarm.json")
}

fn pda(seeds: &[&[u8]], program: &Address) -> Address {
    Address::find_program_address(seeds, program).0
}

fn ata(owner: &Address, mint: &Address) -> Address {
    pda(&[owner.as_ref(), TOKEN.as_ref(), mint.as_ref()], &ATA)
}

fn eata(owner: &Address, mint: &Address) -> Address {
    pda(&[owner.as_ref(), mint.as_ref()], &ESPL)
}

fn mint_vault(mint: &Address) -> Address {
    pda(&[mint.as_ref()], &ESPL)
}

fn buffer(account: &Address, owner: &Address) -> Address {
    pda(&[b"buffer", account.as_ref()], owner)
}

fn record_pda(account: &Address) -> Address {
    pda(&[b"delegation", account.as_ref()], &DLP)
}

fn metadata_pda(account: &Address) -> Address {
    pda(&[b"delegation-metadata", account.as_ref()], &DLP)
}

fn feed() -> Address {
    pda(&[b"price_feed", FEED_PROVIDER.as_bytes(), FEED_SYMBOL.as_bytes()], &ORACLE)
}

fn pk(a: &Address) -> Pubkey {
    as_pubkey(a)
}

fn ix(data: impl anchor_lang::InstructionData, accounts: impl anchor_lang::ToAccountMetas) -> Instruction {
    test_utils::client_ix(program(), data, accounts)
}

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures").join(name)
}

// ---- the world ------------------------------------------------------------------

struct World {
    svm: MagicSVM,
    admin: Keypair,
    keeper: Keypair,
    mint: Address,
    arena: Address,
    ledger: Address,
}

impl World {
    fn round(&self, round_id: u64) -> Address {
        pda(&[ROUND_SEED, self.arena.as_ref(), &[swarm::ring_slot(round_id)]], &program())
    }

    fn player(&self, user: &Address) -> Address {
        pda(&[PLAYER_SEED, self.arena.as_ref(), user.as_ref()], &program())
    }

    fn vault(&self) -> Address {
        ata(&self.arena, &self.mint)
    }

    fn now(&self) -> i64 {
        let c: Clock = self.svm.get_sysvar();
        c.unix_timestamp
    }

    fn set_clock(&mut self, t: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp = t;
        self.svm.set_sysvar(&c);
        self.svm.ephemeral_mut().set_sysvar(&c);
    }

    fn send(&mut self, target: TransactionTarget, signers: &[&Keypair], ixs: Vec<Instruction>, label: &str) {
        send_ixs(&mut self.svm, target, signers, ixs, label);
    }

    fn er(&mut self, signers: &[&Keypair], ixs: Vec<Instruction>, label: &str) {
        self.send(TransactionTarget::Ephemeral, signers, ixs, label);
    }

    /// Sends on the rollup and expects a failure whose logs mention `needle`.
    fn er_fails(&mut self, signers: &[&Keypair], ixs: Vec<Instruction>, needle: &str) {
        let tx = Transaction::new(
            signers,
            Message::new(&ixs, Some(&signers[0].pubkey())),
            self.svm.latest_blockhash_for(TransactionTarget::Ephemeral),
        );
        match self.svm.send_transaction_to(TransactionTarget::Ephemeral, tx) {
            Ok(_) => panic!("expected {needle} but it succeeded"),
            Err(failed) => {
                let logs = failed.meta.logs.join("\n");
                assert!(logs.contains(needle), "expected {needle}, got:\n{logs}");
            }
        }
        self.svm.expire_blockhash_for(TransactionTarget::Ephemeral);
    }

    fn tokens(&self, owner: &Address) -> u64 {
        let a = self.svm.get_account_for(TransactionTarget::Ephemeral, &ata(owner, &self.mint)).expect("token account");
        u64::from_le_bytes(a.data[64..72].try_into().unwrap())
    }

    fn vault_tokens(&self) -> u64 {
        let a = self.svm.get_account_for(TransactionTarget::Ephemeral, &self.vault()).expect("vault");
        u64::from_le_bytes(a.data[64..72].try_into().unwrap())
    }

    fn read<T: AccountDeserialize>(&self, address: &Address) -> T {
        let a = self.svm.get_account_for(TransactionTarget::Ephemeral, address).expect("account");
        T::try_deserialize(&mut a.data.as_slice()).expect("deserialize")
    }

    fn round_state(&self, round_id: u64) -> Round {
        self.read(&self.round(round_id))
    }

    fn player_state(&self, user: &Address) -> Player {
        self.read(&self.player(user))
    }

    fn ledger_state(&self) -> Ledger {
        self.read(&self.ledger)
    }

    fn set_price(&mut self, price: i64) {
        let ts = self.now() as u64 * 1_000_000_000;
        let mut data = FEED_UPDATE.to_vec();
        borsh_str(&mut data, FEED_PROVIDER);
        borsh_str(&mut data, FEED_SYMBOL);
        data.extend_from_slice(feed().as_ref());
        data.extend_from_slice(&ts.to_le_bytes());
        data.extend_from_slice(&(price as i128).to_le_bytes());
        data.extend_from_slice(&[0u8; 128]);
        data.push(0);
        let update = Instruction {
            program_id: ORACLE,
            accounts: vec![AccountMeta::new(self.admin.pubkey(), true), AccountMeta::new(feed(), false)],
            data,
        };
        let admin = self.admin.insecure_clone();
        self.er(&[&admin], vec![update], "update price");
    }

    fn settings(&self, paused: bool) -> Settings {
        Settings {
            paused,
            keeper: pk(&self.keeper.pubkey()),
            min_stake: 100_000,
            max_stake: 5_000_000,
            rake_bps: 500,
            fee_bps: 200,
        }
    }

    // ---- instructions -----------------------------------------------------------

    fn play_accounts(&self, signer: &Address, user: &Address, round_id: u64, session: Option<Address>) -> accounts::Play {
        accounts::Play {
            signer: pk(signer),
            user: pk(user),
            arena: pk(&self.arena),
            ledger: pk(&self.ledger),
            round: pk(&self.round(round_id)),
            player: pk(&self.player(user)),
            user_tokens: pk(&ata(user, &self.mint)),
            vault: pk(&self.vault()),
            price_feed: pk(&feed()),
            token_program: pk(&TOKEN),
            session_token: Some(pk(&session.unwrap_or_else(program))),
        }
    }

    fn place(&self, signer: &Address, user: &Address, session: Option<Address>, round_id: u64, tick: u8, lo: i64, hi: i64, stake: u64) -> Instruction {
        ix(
            instruction::PlaceGate { round_id, tick, lo, hi, stake },
            self.play_accounts(signer, user, round_id, session),
        )
    }

    fn pull(&self, user: &Address, round_id: u64, index: u8) -> Instruction {
        ix(instruction::PullOut { round_id, index }, self.play_accounts(user, user, round_id, None))
    }

    fn claim(&self, signer: &Address, user: &Address, session: Option<Address>) -> Instruction {
        ix(
            instruction::Claim {},
            accounts::Claim {
                signer: pk(signer),
                user: pk(user),
                arena: pk(&self.arena),
                player: pk(&self.player(user)),
                user_tokens: pk(&ata(user, &self.mint)),
                vault: pk(&self.vault()),
                token_program: pk(&TOKEN),
                session_token: Some(pk(&session.unwrap_or_else(program))),
            },
        )
    }

    fn crank(&self, data: impl anchor_lang::InstructionData, signer: &Address, round_id: u64, players: &[Address]) -> Instruction {
        let mut i = ix(
            data,
            accounts::Crank {
                signer: pk(signer),
                arena: pk(&self.arena),
                ledger: pk(&self.ledger),
                round: pk(&self.round(round_id)),
            },
        );
        for p in players {
            i.accounts.push(AccountMeta::new(self.player(p), false));
        }
        i
    }

    fn open(&self, signer: &Address, round_id: u64) -> Instruction {
        ix(
            instruction::OpenRound { round_id },
            accounts::OpenRound { signer: pk(signer), arena: pk(&self.arena), round: pk(&self.round(round_id)) },
        )
    }

    fn record(&self, signer: &Address, round_id: u64) -> Instruction {
        ix(
            instruction::Record { round_id },
            accounts::Record_ {
                keeper: pk(signer),
                arena: pk(&self.arena),
                ledger: pk(&self.ledger),
                round: pk(&self.round(round_id)),
                price_feed: pk(&feed()),
            },
        )
    }

    fn post_vol(&self, signer: &Address, vol_bps: u32) -> Instruction {
        ix(
            instruction::PostVol { vol_bps },
            accounts::KeeperLedger { keeper: pk(signer), arena: pk(&self.arena), ledger: pk(&self.ledger) },
        )
    }

    fn update_settings(&self, signer: &Address, settings: Settings) -> Instruction {
        ix(
            instruction::UpdateSettings { settings },
            accounts::AdminLedger { admin: pk(signer), arena: pk(&self.arena), ledger: pk(&self.ledger) },
        )
    }
}

fn borsh_str(buf: &mut Vec<u8>, s: &str) {
    buf.extend_from_slice(&(s.len() as u32).to_le_bytes());
    buf.extend_from_slice(s.as_bytes());
}

fn token_ix(code: u8, accounts: Vec<AccountMeta>, amount: u64) -> Instruction {
    let mut data = vec![code];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction { program_id: TOKEN, accounts, data }
}

fn create_ata_ix(payer: Address, owner: Address, mint: Address) -> Instruction {
    Instruction {
        program_id: ATA,
        accounts: vec![
            AccountMeta::new(payer, true),
            AccountMeta::new(ata(&owner, &mint), false),
            AccountMeta::new_readonly(owner, false),
            AccountMeta::new_readonly(mint, false),
            AccountMeta::new_readonly(solana_sdk_ids::system_program::id(), false),
            AccountMeta::new_readonly(TOKEN, false),
        ],
        data: vec![],
    }
}

/// Moves `amount` of `owner`'s base-layer tokens into rollup custody.
fn to_rollup_ixs(payer: Address, owner: Address, mint: Address, amount: u64, validator: Address) -> Vec<Instruction> {
    let e = eata(&owner, &mint);
    let v = mint_vault(&mint);
    let mut deposit = vec![2];
    deposit.extend_from_slice(&amount.to_le_bytes());
    let mut delegate = vec![4];
    delegate.extend_from_slice(validator.as_ref());
    vec![
        Instruction {
            program_id: ESPL,
            accounts: vec![
                AccountMeta::new(e, false),
                AccountMeta::new(payer, true),
                AccountMeta::new_readonly(owner, false),
                AccountMeta::new_readonly(mint, false),
                AccountMeta::new_readonly(solana_sdk_ids::system_program::id(), false),
            ],
            data: vec![0],
        },
        Instruction {
            program_id: ESPL,
            accounts: vec![
                AccountMeta::new(e, false),
                AccountMeta::new_readonly(v, false),
                AccountMeta::new_readonly(mint, false),
                AccountMeta::new(ata(&owner, &mint), false),
                AccountMeta::new(ata(&v, &mint), false),
                AccountMeta::new_readonly(owner, true),
                AccountMeta::new_readonly(TOKEN, false),
            ],
            data: deposit,
        },
        Instruction {
            program_id: ESPL,
            accounts: vec![
                AccountMeta::new(payer, true),
                AccountMeta::new(e, false),
                AccountMeta::new_readonly(ESPL, false),
                AccountMeta::new(buffer(&e, &ESPL), false),
                AccountMeta::new(record_pda(&e), false),
                AccountMeta::new(metadata_pda(&e), false),
                AccountMeta::new_readonly(DLP, false),
                AccountMeta::new_readonly(solana_sdk_ids::system_program::id(), false),
            ],
            data: delegate,
        },
    ]
}

fn delegate_accounts(account: &Address) -> (Pubkey, Pubkey, Pubkey) {
    let a = pk(account);
    (
        ephemeral_rollups_sdk::pda::delegate_buffer_pda_from_delegated_account_and_owner_program(&a, &pk(&program())),
        ephemeral_rollups_sdk::pda::delegation_record_pda_from_delegated_account(&a),
        ephemeral_rollups_sdk::pda::delegation_metadata_pda_from_delegated_account(&a),
    )
}

fn with_validator(mut i: Instruction, validator: Address) -> Instruction {
    i.accounts.push(AccountMeta::new_readonly(validator, false));
    i
}

/// An arena with its ring and ledger on the rollup, and `users` funded and delegated.
fn setup(users: &[&Keypair]) -> World {
    let admin = Keypair::new();
    let keeper = Keypair::new();
    let mint_kp = Keypair::new();
    let mint = mint_kp.pubkey();
    let mut svm = MagicSVM::new();
    svm.add_program_from_file(program(), test_utils::program_so_path(env!("CARGO_MANIFEST_DIR"), "swarm")).unwrap();
    svm.add_program_from_file(ORACLE, fixture("ephemeral_oracle.so")).unwrap();
    svm.add_program_from_file(as_address(session_keys::ID), fixture("session-keys.so")).unwrap();
    svm.airdrop(&admin.pubkey(), 20 * LAMPORTS_PER_SOL).unwrap();
    svm.airdrop(&keeper.pubkey(), LAMPORTS_PER_SOL).unwrap();
    for u in users {
        svm.airdrop(&u.pubkey(), LAMPORTS_PER_SOL).unwrap();
    }
    let validator = svm.validator_identity();
    let arena = pda(&[ARENA_SEED, mint.as_ref(), feed().as_ref()], &program());
    let ledger = pda(&[LEDGER_SEED, arena.as_ref()], &program());
    let mut w = World { svm, admin, keeper, mint, arena, ledger };

    // start on a round boundary, plus one second
    let t0 = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
    w.set_clock(t0 - t0 % ROUND_SECS as i64 + 1);

    let admin = w.admin.insecure_clone();
    let base = TransactionTarget::Base;
    let rent = w.svm.minimum_balance_for_rent_exemption(MINT_SIZE as usize);
    let mut init_mint = vec![20, 6];
    init_mint.extend_from_slice(admin.pubkey().as_ref());
    init_mint.push(0);
    w.send(
        base,
        &[&admin, &mint_kp],
        vec![
            solana_system_interface::instruction::create_account(&admin.pubkey(), &mint, rent, MINT_SIZE, &TOKEN),
            Instruction { program_id: TOKEN, accounts: vec![AccountMeta::new(mint, false)], data: init_mint },
        ],
        "create mint",
    );
    let mut owners: Vec<Address> = users.iter().map(|u| u.pubkey()).collect();
    owners.push(admin.pubkey());
    for o in &owners {
        let amount = if *o == admin.pubkey() { SEED + 1_000_000 } else { DEPOSIT };
        w.send(
            base,
            &[&admin],
            vec![
                create_ata_ix(admin.pubkey(), *o, mint),
                token_ix(
                    7,
                    vec![AccountMeta::new(mint, false), AccountMeta::new(ata(o, &mint), false), AccountMeta::new_readonly(admin.pubkey(), true)],
                    amount,
                ),
            ],
            "fund",
        );
    }

    // the price feed, as on the real rollup
    let mut init = FEED_INIT.to_vec();
    borsh_str(&mut init, FEED_PROVIDER);
    borsh_str(&mut init, FEED_SYMBOL);
    init.extend_from_slice(feed().as_ref());
    init.extend_from_slice(&0i32.to_le_bytes());
    let mut del = FEED_DELEGATE.to_vec();
    borsh_str(&mut del, FEED_PROVIDER);
    borsh_str(&mut del, FEED_SYMBOL);
    w.send(
        base,
        &[&admin],
        vec![
            Instruction {
                program_id: ORACLE,
                accounts: vec![
                    AccountMeta::new(admin.pubkey(), true),
                    AccountMeta::new(feed(), false),
                    AccountMeta::new_readonly(solana_sdk_ids::system_program::id(), false),
                ],
                data: init,
            },
            Instruction {
                program_id: ORACLE,
                accounts: vec![
                    AccountMeta::new(admin.pubkey(), true),
                    AccountMeta::new(feed(), false),
                    AccountMeta::new(buffer(&feed(), &ORACLE), false),
                    AccountMeta::new(record_pda(&feed()), false),
                    AccountMeta::new(metadata_pda(&feed()), false),
                    AccountMeta::new_readonly(ORACLE, false),
                    AccountMeta::new_readonly(DLP, false),
                    AccountMeta::new_readonly(solana_sdk_ids::system_program::id(), false),
                ],
                data: del,
            },
        ],
        "price feed",
    );

    // the arena
    let v = mint_vault(&mint);
    let ve = eata(&v, &mint);
    let ae = eata(&arena, &mint);
    let create = with_validator(
        ix(
            instruction::CreateArena {
                price_feed: pk(&feed()),
                price_feed_id: feed().to_bytes(),
                round_secs: ROUND_SECS,
                lock_secs: LOCK_SECS,
                settings: w.settings(false),
                seed_jackpot: SEED,
            },
            accounts::CreateArena {
                admin: pk(&admin.pubkey()),
                mint: pk(&mint),
                arena: pk(&arena),
                ledger: pk(&ledger),
                vault: pk(&ata(&arena, &mint)),
                admin_tokens: pk(&ata(&admin.pubkey(), &mint)),
                arena_eata: pk(&ae),
                arena_eata_buffer: pk(&buffer(&ae, &ESPL)),
                arena_eata_record: pk(&record_pda(&ae)),
                arena_eata_metadata: pk(&metadata_pda(&ae)),
                mint_vault: pk(&v),
                mint_vault_eata: pk(&ve),
                mint_vault_ata: pk(&ata(&v, &mint)),
                mint_vault_eata_buffer: pk(&buffer(&ve, &ESPL)),
                mint_vault_eata_record: pk(&record_pda(&ve)),
                mint_vault_eata_metadata: pk(&metadata_pda(&ve)),
                ephemeral_token_program: pk(&ESPL),
                delegation_program: pk(&DLP),
                token_program: pk(&TOKEN),
                associated_token_program: pk(&ATA),
                system_program: system_program::ID,
            },
        ),
        validator,
    );
    let mut cu = vec![2];
    cu.extend_from_slice(&1_400_000u32.to_le_bytes());
    w.send(base, &[&admin], vec![Instruction { program_id: COMPUTE, accounts: vec![], data: cu }, create], "create arena");

    for slot in 0..RING as u8 {
        let round = pda(&[ROUND_SEED, arena.as_ref(), &[slot]], &program());
        let (b, r, m) = delegate_accounts(&round);
        w.send(
            base,
            &[&admin],
            vec![
                ix(
                    instruction::CreateRound { slot },
                    accounts::CreateRound { admin: pk(&admin.pubkey()), arena: pk(&arena), round: pk(&round), system_program: system_program::ID },
                ),
                with_validator(
                    ix(
                        instruction::DelegateRound { slot },
                        accounts::DelegateRound {
                            admin: pk(&admin.pubkey()),
                            arena: pk(&arena),
                            buffer_round: b,
                            delegation_record_round: r,
                            delegation_metadata_round: m,
                            round: pk(&round),
                            owner_program: pk(&program()),
                            delegation_program: pk(&DLP),
                            system_program: system_program::ID,
                        },
                    ),
                    validator,
                ),
            ],
            "ring slot",
        );
    }
    let (b, r, m) = delegate_accounts(&ledger);
    w.send(
        base,
        &[&admin],
        vec![with_validator(
            ix(
                instruction::DelegateLedger {},
                accounts::DelegateLedger {
                    admin: pk(&admin.pubkey()),
                    arena: pk(&arena),
                    buffer_ledger: b,
                    delegation_record_ledger: r,
                    delegation_metadata_ledger: m,
                    ledger: pk(&ledger),
                    owner_program: pk(&program()),
                    delegation_program: pk(&DLP),
                    system_program: system_program::ID,
                },
            ),
            validator,
        )],
        "delegate ledger",
    );

    for u in users {
        let player = w.player(&u.pubkey());
        let (b, r, m) = delegate_accounts(&player);
        let mut ixs = vec![
            ix(
                instruction::CreatePlayer {},
                accounts::CreatePlayer {
                    payer: pk(&admin.pubkey()),
                    user: pk(&u.pubkey()),
                    arena: pk(&arena),
                    player: pk(&player),
                    system_program: system_program::ID,
                },
            ),
            with_validator(
                ix(
                    instruction::DelegatePlayer {},
                    accounts::DelegatePlayer {
                        payer: pk(&admin.pubkey()),
                        user: pk(&u.pubkey()),
                        arena: pk(&arena),
                        buffer_player: b,
                        delegation_record_player: r,
                        delegation_metadata_player: m,
                        player: pk(&player),
                        owner_program: pk(&program()),
                        delegation_program: pk(&DLP),
                        system_program: system_program::ID,
                    },
                ),
                validator,
            ),
        ];
        ixs.extend(to_rollup_ixs(admin.pubkey(), u.pubkey(), mint, DEPOSIT, validator));
        w.send(base, &[&admin, *u], ixs, "player joins");
    }
    // the admin keeps a little on the rollup to receive fees
    let ixs = to_rollup_ixs(admin.pubkey(), admin.pubkey(), mint, 1_000_000, validator);
    w.send(base, &[&admin], ixs, "admin custody");

    w.set_price(P);
    let keeper = w.keeper.insecure_clone();
    let post = w.post_vol(&keeper.pubkey(), VOL);
    w.er(&[&keeper], vec![post], "post vol");
    w
}

/// One standard deviation of the price move over `secs` at 60% a year.
fn sigma(secs: i64) -> i64 {
    (P as f64 * 0.6 * (secs as f64 / 31_536_000.0).sqrt()) as i64
}

/// Records every second of `round_id` at price `P`, one second at a time.
fn record_all(w: &mut World, round_id: u64) {
    let start = round_id as i64 * ROUND_SECS as i64;
    let keeper = w.keeper.insecure_clone();
    for k in 1..=ROUND_SECS as i64 {
        w.set_clock(start + k);
        w.set_price(P);
        let rec = w.record(&keeper.pubkey(), round_id);
        w.er(&[&keeper], vec![rec], "record");
    }
}

#[test]
fn a_round_from_gates_to_claims() {
    let (a, b, c, d) = (Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new());
    let mut w = setup(&[&a, &b, &c, &d]);
    let (pa, pb, pc, pd) = (a.pubkey(), b.pubkey(), c.pubkey(), d.pubkey());
    let total_before: u64 = [pa, pb, pc, pd, w.admin.pubkey()].iter().map(|u| w.tokens(u)).sum::<u64>() + w.vault_tokens();
    assert_eq!(w.vault_tokens(), SEED);

    let round_id = (w.now() / ROUND_SECS as i64 + 2) as u64;
    let start = round_id as i64 * ROUND_SECS as i64;
    let open = w.open(&pc, round_id);
    w.er(&[&c], vec![open], "open round");
    assert_eq!(w.round_state(round_id).phase, Phase::Open);

    // B plays through a session key, with the arena approved to spend its stakes
    let session_signer = Keypair::new();
    w.svm.airdrop(&session_signer.pubkey(), LAMPORTS_PER_SOL).unwrap();
    let session = pda(
        &[SessionTokenV2::SEED_PREFIX.as_bytes(), program().as_ref(), session_signer.pubkey().as_ref(), pb.as_ref()],
        &as_address(session_keys::ID),
    );
    let create_session = test_utils::client_ix(
        as_address(session_keys::ID),
        session_keys::instruction::CreateSessionV2 { top_up: Some(true), valid_until: Some(w.now() + 3600), lamports: Some(5_000_000) },
        session_keys::accounts::CreateSessionTokenV2 {
            session_token: pk(&session),
            session_signer: pk(&session_signer.pubkey()),
            fee_payer: pk(&pb),
            authority: pk(&pb),
            target_program: pk(&program()),
            system_program: system_program::ID,
        },
    );
    w.send(TransactionTarget::Base, &[&b, &session_signer], vec![create_session], "create session");
    let approve = token_ix(
        4,
        vec![AccountMeta::new(ata(&pb, &w.mint), false), AccountMeta::new_readonly(w.arena, false), AccountMeta::new_readonly(pb, true)],
        5_000_000,
    );
    w.er(&[&b], vec![approve], "approve arena");

    let s10 = sigma(start + 10 - w.now());
    let s12 = sigma(start + 12 - w.now());
    let s15 = sigma(start + 15 - w.now());
    let s5 = sigma(start + 5 - w.now());

    // guards
    let too_safe = w.place(&pa, &pa, None, round_id, 10, P - 3 * s10, P + 3 * s10, 1_000_000);
    w.er_fails(&[&a], vec![too_safe], "GateTooSafe");
    // just past a coin flip (about 55%) is already too long
    let past_medium = w.place(&pa, &pa, None, round_id, 10, P - 3 * s10 / 4, P + 3 * s10 / 4, 1_000_000);
    w.er_fails(&[&a], vec![past_medium], "GateTooSafe");
    let too_far = w.place(&pa, &pa, None, round_id, 10, P + P / 10, P + P / 10 + 1_000, 1_000_000);
    w.er_fails(&[&a], vec![too_far], "GateTooFar");
    let tiny = w.place(&pa, &pa, None, round_id, 10, P - s10 / 2, P + s10 / 2, 50_000);
    w.er_fails(&[&a], vec![tiny], "StakeOutOfRange");
    let no_tick = w.place(&pa, &pa, None, round_id, 0, P - s10 / 2, P + s10 / 2, 1_000_000);
    w.er_fails(&[&a], vec![no_tick], "BadGate");
    let wrong_session = w.place(&session_signer.pubkey(), &pa, Some(session), round_id, 10, P - s10 / 2, P + s10 / 2, 1_000_000);
    w.er_fails(&[&session_signer], vec![wrong_session], "InvalidToken");
    let not_keeper = w.post_vol(&pa, VOL);
    w.er_fails(&[&a], vec![not_keeper], "NotKeeper");
    let not_admin = w.update_settings(&pa, w.settings(true));
    w.er_fails(&[&a], vec![not_admin], "NotAdmin");

    // a pause blocks new gates
    let admin = w.admin.insecure_clone();
    let pause = w.update_settings(&admin.pubkey(), w.settings(true));
    w.er(&[&admin], vec![pause], "pause");
    let paused = w.place(&pa, &pa, None, round_id, 10, P - s10 / 2, P + s10 / 2, 1_000_000);
    w.er_fails(&[&a], vec![paused], "Paused");
    let resume = w.update_settings(&admin.pubkey(), w.settings(false));
    w.er(&[&admin], vec![resume], "resume");

    // A: a wide gate the price threads and a high one it misses
    let a1 = w.place(&pa, &pa, None, round_id, 10, P - 2 * s10 / 5, P + 2 * s10 / 5, 2_000_000);
    let a2 = w.place(&pa, &pa, None, round_id, 12, P + s12, P + 3 * s12, 1_000_000);
    w.er(&[&a], vec![a1, a2], "A places");
    // two gates per round: a third is refused
    let a3 = w.place(&pa, &pa, None, round_id, 14, P - s15 / 4, P + s15 / 4, 1_000_000);
    w.er_fails(&[&a], vec![a3], "HandFull");
    // B: a queen gate (under 10%) through the session key
    let b1 = w.place(&session_signer.pubkey(), &pb, Some(session), round_id, 15, P - s15 / 20, P + s15 / 20, 1_000_000);
    w.er(&[&session_signer], vec![b1], "B places by session");
    // C: a low gate it misses
    let c1 = w.place(&pc, &pc, None, round_id, 5, P - 4 * s5, P - 2 * s5, 3_000_000);
    w.er(&[&c], vec![c1], "C places");
    // D: places, then pulls out for 90% back
    let d1 = w.place(&pd, &pd, None, round_id, 8, P - s10 / 2, P + s10 / 2, 1_000_000);
    w.er(&[&d], vec![d1], "D places");
    // a second gate on the other side of the price at the same second would
    // make a near-sure pair: the hand's chances add up past 50%
    let d2 = w.place(&pd, &pd, None, round_id, 8, P + s10 / 2, P + 3 * s10 / 2, 1_000_000);
    w.er_fails(&[&d], vec![d2], "HandTooSafe");
    let d_out = w.pull(&pd, round_id, 0);
    w.er(&[&d], vec![d_out], "D pulls out");
    assert_eq!(w.tokens(&pd), DEPOSIT - 100_000);

    let round = w.round_state(round_id);
    assert_eq!((round.players, round.gates, round.pot), (3, 4, 7_100_000));
    let hand_a = w.player_state(&pa).hands[swarm::ring_slot(round_id) as usize];
    let hand_b = w.player_state(&pb).hands[swarm::ring_slot(round_id) as usize];
    assert!(math::is_queen(hand_b.gates[0].chance_bps), "B's gate should be a queen: {}", hand_b.gates[0].chance_bps);
    assert!((3_000..=4_500).contains(&hand_a.gates[0].chance_bps), "{}", hand_a.gates[0].chance_bps);

    // after lock nothing changes
    w.set_clock(start - LOCK_SECS as i64 + 1);
    w.set_price(P);
    let late = w.place(&pa, &pa, None, round_id, 10, P - s10 / 2, P + s10 / 2, 1_000_000);
    w.er_fails(&[&a], vec![late], "Locked");

    // the keeper records all 20 seconds; the price sits at P throughout
    record_all(&mut w, round_id);
    let round = w.round_state(round_id);
    assert_eq!(round.phase, Phase::Scoring);
    assert!(round.prices[1..=ROUND_SECS as usize].iter().all(|&p| p == P));

    let score = w.crank(instruction::Score { round_id }, &pd, round_id, &[pa, pb, pc, pd]);
    w.er(&[&d], vec![score], "score");
    let round = w.round_state(round_id);
    assert_eq!((round.phase, round.threaded), (Phase::Paying, 2));

    // the expected split, from the same maths
    let wa = hand_a.gates[0].weight;
    let wb = hand_b.gates[0].weight;
    let split = math::split(math::Finished {
        pot: 7_100_000,
        jackpot: SEED,
        rake_bps: 500,
        fee_bps: 200,
        rush: math::is_rush(round_id),
        any_threaded: true,
        any_queen: true,
    });
    assert_eq!((round.winners_pool, round.queens_pool), (split.winners, split.queens));
    let pay_a = math::pro_rata(split.winners, wa, wa + wb);
    let pay_b = math::pro_rata(split.winners, wb, wa + wb) + math::queen_win(split.queens, wb, wb, 1_000_000);

    let pay = w.crank(instruction::Pay { round_id }, &pd, round_id, &[pa, pb, pc]);
    w.er(&[&d], vec![pay], "pay");
    assert_eq!(w.round_state(round_id).phase, Phase::Idle);
    let (sa, sb, sc) = (w.player_state(&pa), w.player_state(&pb), w.player_state(&pc));
    assert_eq!((sa.credit, sb.credit, sc.credit), (pay_a, pay_b, 0));
    assert_eq!((sa.streak, sb.streak, sc.streak), (1, 1, 0));
    assert_eq!((sa.record.gates, sa.record.threaded, sa.record.won), (2, 1, pay_a));

    let claim_a = w.claim(&pa, &pa, None);
    w.er(&[&a], vec![claim_a], "A claims");
    let claim_b = w.claim(&session_signer.pubkey(), &pb, Some(session));
    w.er(&[&session_signer], vec![claim_b], "B claims by session");
    assert_eq!(w.tokens(&pa), DEPOSIT - 3_000_000 + pay_a);
    assert_eq!(w.tokens(&pb), DEPOSIT - 1_000_000 + pay_b);
    let nothing = w.claim(&pc, &pc, None);
    w.er_fails(&[&c], vec![nothing], "NothingToClaim");

    // the books: the ledger matches the maths and no token was created or lost
    let ledger = w.ledger_state();
    assert_eq!(ledger.fees, split.fee);
    assert_eq!(ledger.jackpot, split.jackpot + (split.winners + split.queens - pay_a - pay_b));
    assert_eq!(ledger.totals.gates, 4);
    assert_eq!(ledger.totals.staked, 7_000_000);
    assert_eq!(ledger.totals.paid, pay_a + pay_b);
    assert_eq!(ledger.totals.rounds, 1);
    assert_eq!(w.vault_tokens(), ledger.jackpot + ledger.fees);

    // the admin takes the fees
    let admin_before = w.tokens(&admin.pubkey());
    let withdraw = ix(
        instruction::WithdrawFees {},
        accounts::WithdrawFees {
            admin: pk(&admin.pubkey()),
            arena: pk(&w.arena),
            ledger: pk(&w.ledger),
            vault: pk(&w.vault()),
            admin_tokens: pk(&ata(&admin.pubkey(), &w.mint)),
            token_program: pk(&TOKEN),
        },
    );
    w.er(&[&admin], vec![withdraw], "withdraw fees");
    assert_eq!(w.tokens(&admin.pubkey()), admin_before + split.fee);
    assert_eq!(w.ledger_state().fees, 0);
    let total_after: u64 = [pa, pb, pc, pd, admin.pubkey()].iter().map(|u| w.tokens(u)).sum::<u64>() + w.vault_tokens();
    assert_eq!(total_after, total_before);
}

#[test]
fn a_missed_second_voids_and_refunds() {
    let (a, c) = (Keypair::new(), Keypair::new());
    let mut w = setup(&[&a, &c]);
    let (pa, pc) = (a.pubkey(), c.pubkey());

    let round_id = (w.now() / ROUND_SECS as i64 + 2) as u64;
    let start = round_id as i64 * ROUND_SECS as i64;

    // rounds can't be parked far ahead to block a ring slot
    let far = w.open(&pc, round_id + RING as u64);
    w.er_fails(&[&c], vec![far], "CantOpen");

    let open = w.open(&pc, round_id);
    w.er(&[&c], vec![open], "open round");
    let s = sigma(start + 10 - w.now());
    let gate = w.place(&pa, &pa, None, round_id, 10, P - s / 2, P + s / 2, 2_000_000);
    w.er(&[&a], vec![gate], "A places");
    assert_eq!(w.tokens(&pa), DEPOSIT - 2_000_000);

    // second 1 is recorded on time; nobody records second 2
    w.set_clock(start + 1);
    w.set_price(P);
    let keeper = w.keeper.insecure_clone();
    let rec = w.record(&keeper.pubkey(), round_id);
    w.er(&[&keeper], vec![rec], "record second 1");
    let too_soon = w.crank(instruction::VoidMissed { round_id }, &pc, round_id, &[]);
    w.er_fails(&[&c], vec![too_soon], "NotVoid");

    // past the grace, anyone can void it
    w.set_clock(start + 2 + swarm::RECORD_GRACE_SECS + 1);
    let void = w.crank(instruction::VoidMissed { round_id }, &pc, round_id, &[]);
    w.er(&[&c], vec![void], "void");
    assert_eq!(w.round_state(round_id).phase, Phase::Void);
    assert_eq!(w.ledger_state().totals.voided, 1);

    let refund = w.crank(instruction::Refund { round_id }, &pc, round_id, &[pa]);
    w.er(&[&c], vec![refund], "refund");
    assert_eq!(w.round_state(round_id).phase, Phase::Idle);
    assert_eq!(w.player_state(&pa).credit, 2_000_000);
    let claim = w.claim(&pa, &pa, None);
    w.er(&[&a], vec![claim], "claim refund");
    assert_eq!(w.tokens(&pa), DEPOSIT);
    assert_eq!(w.vault_tokens(), SEED);

    // the slot is free again for a later round
    let again = round_id + RING as u64;
    w.set_clock(again as i64 * ROUND_SECS as i64 - 3 * ROUND_SECS as i64);
    let reopen = w.open(&pc, again);
    w.er(&[&c], vec![reopen], "reopen slot");
}
