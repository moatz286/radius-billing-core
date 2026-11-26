import { Injectable } from '@nestjs/common';
import { PasswordHasher } from '@nestjs/authentication';
import type { AuthUser } from './auth-user.js';
import { UsersRepository } from './users.repository.js';

@Injectable()
export class CredentialsService {
  constructor(
    private readonly users: UsersRepository,
    private readonly hasher: PasswordHasher,
  ) {}

  /** The user, or null when the email or the password is wrong (the same answer for both). */
  async verify(email: string, password: string): Promise<AuthUser | null> {
    const found = await this.users.findCredentials(email);
    // With no account this still checks a dummy hash, so timing does not reveal which emails exist.
    const valid = await this.hasher.verify(password, found?.passwordHash);
    if (!valid || !found) return null;
    if (this.hasher.needsRehash(found.passwordHash)) {
      await this.users.updatePasswordHash(found.user.id, await this.hasher.hash(password));
    }
    await this.users.touchLogin(found.user.id);
    return found.user;
  }

  hash(password: string): Promise<string> {
    return this.hasher.hash(password);
  }
}
