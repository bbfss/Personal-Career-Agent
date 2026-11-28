export interface Mailer {
  send(email: string, code: string): Promise<void>
}
export class CapturingMailer implements Mailer {
  messages: { email: string; code: string }[] = []
  async send(email: string, code: string) {
    this.messages.push({ email, code })
  }
}
export class ResendMailer implements Mailer {
  constructor(
    private key: string,
    private from: string,
  ) {}
  async send(email: string, code: string) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + this.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: this.from,
        to: [email],
        subject: 'Career Agent verification code',
        text: 'Your verification code is ' + code + '. It expires in five minutes.',
      }),
    })
    if (!response.ok) throw new Error('Mail delivery failed')
  }
}
