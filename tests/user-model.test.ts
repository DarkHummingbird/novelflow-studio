import { describe, expect, it } from 'vitest';
import { userModel } from '../server/user-model';

describe('用户自带模型密钥', () => {
  it('只连接指定厂商的官方地址，使用本次输入的密钥', () => {
    expect(userModel({ vendor: 'deepseek', apiKey: 'sk-user-one', model: 'deepseek-chat', baseUrl: 'https://evil.invalid' }))
      .toMatchObject({ apiKey: 'sk-user-one', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' });
    expect(userModel({ vendor: 'gemini', apiKey: 'key-two', model: 'gemini-2.5-flash' }))
      .toMatchObject({ apiKey: 'key-two', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' });
  });
  it('拒绝无密钥、跨厂商模型和恶意模型地址', () => {
    for (const input of [
      { vendor: 'deepseek', apiKey: '', model: 'deepseek-chat' },
      { vendor: 'gemini', apiKey: 'key', model: 'deepseek-chat' },
      { vendor: 'deepseek', apiKey: 'key', model: 'deepseek-../../secret' },
      { vendor: 'unknown', apiKey: 'key', model: 'deepseek-chat' },
    ]) expect(() => userModel(input)).toThrow();
  });
});
