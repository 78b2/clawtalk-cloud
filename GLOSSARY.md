# AZID TALK

A web-only, multi-tenant cloud contact center. Each customer organisation's calls, users and data are kept strictly apart, and all call handling follows deterministic rules.

## Language

### Tenancy

**Tenant**:
A customer organisation using AZID TALK, and the unit of data isolation.
_Avoid_: Account, customer, org, company

**Tenant Context**:
The Tenant that one unit of database work is done for, taken only from a trusted source: the verified login token or a variable set by our own dialplan.
_Avoid_: Current tenant header, session tenant

**Tenant Status**:
The lifecycle state of a Tenant: ACTIVE, SUSPENDED, DELINQUENT or CANCELED. Users of ACTIVE and DELINQUENT Tenants may log in and place calls. Users of SUSPENDED and CANCELED Tenants are refused, even with the correct password.
_Avoid_: Account status, tenant state

**Platform Tenant**:
An ordinary Tenant that holds the platform operators' SUPER_ADMIN Users. It has no special access to other Tenants' data.
_Avoid_: Root tenant, system tenant, admin tenant

### People

**User**:
A person who can log in. A User belongs to exactly one Tenant and has exactly one Role.
_Avoid_: Account, member, login

**Role**:
What a User is allowed to do: one of SUPER_ADMIN, ADMIN, SUPERVISOR or AGENT.
_Avoid_: Permission, group

**Agent**:
A User with the AGENT Role who handles calls in the Softphone. It is a Role, not a separate kind of record.
_Avoid_: Operator, rep, seat (a seat is a billing unit)

**Supervisor**:
A User who monitors Agents and queues.
_Avoid_: Manager, team lead

**Session**:
One login of a User from one browser. It ends on logout, on expiry, or when it is revoked.
_Avoid_: Login, connection, socket

**Refresh Token**:
The single-use secret that renews a Session's short-lived access without asking for the password again. It is replaced on every use.
_Avoid_: Refresh JWT, remember-me token, session token

### Telephony

**Extension**:
A 3–6 digit internal dial number assigned to one User, unique within its Tenant.
_Avoid_: Line, DID, number

**SIP User**:
The globally unique SIP username the SIP edge authenticates, bound to one Extension. Nobody dials it.
_Avoid_: SIP account, username, endpoint, AOR

**Ephemeral SIP Credential**:
A short-lived, signed password that lets a SIP User register, issued per session instead of a stored password (ADR-0002).
_Avoid_: SIP password, secret

**Revocation Cutoff**:
A point in time per SIP User. Every Ephemeral SIP Credential that expires at or before it is refused, and credentials issued afterwards still work.
_Avoid_: Revocation flag, blacklist

**Call Leg**:
One side of a call through the media server. A call between two parties has two Call Legs.
_Avoid_: Channel (in domain language), call (for a single leg)

**CDR**:
The permanent record of one ended Call Leg.
_Avoid_: Call log, call history

**Dev Credential Issuer**:
A development-only endpoint that issues Ephemeral SIP Credentials for fixture Tenants without login. It never exists in production.
_Avoid_: Test login, fake auth

**Softphone**:
The calling client inside the AZID TALK web app, and the only client that places or answers calls.
_Avoid_: Dialer app, phone app

**Media Edge**:
The component that connects browser WebRTC media to the plain RTP used inside the platform (ADR-0001).
_Avoid_: Media proxy, SBC

**ESL Bridge**:
The part of the API that turns media-server events into AZID TALK domain events and sends call-control commands back.
_Avoid_: FS client, event listener
