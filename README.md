# focus hourglass

**your time is running out. stop pretending it isn't.**

a focus timer built on memento mori: three 90-minute blocks a day, one task per block, and an hourglass that empties while you work.

[open the app](https://focushourglass.vercel.app)

![focus hourglass](docs/app.jpg)

## what it does

- **name the task first.** the timer does not start until you write down what you are working on.
- **watch the sand.** the hourglass drains in real time, and pausing freezes it mid-flow.
- **finish the thing.** when time is up, you either mark the task done or add time until it is.
- **look back.** a calendar and analytics show the minutes you were focused, and on what.
- **remember the deadline.** a live countdown of the time you have left.

available in english, german, french and spanish.

## stack

| | |
|:--|:--|
| app | react 19, tanstack start, typescript, tailwind |
| data and accounts | supabase |
| payments | stripe |
| email | resend |
| hosting | vercel |

the first versions were generated with lovable. it now runs on vercel.

## run it

```sh
git clone https://github.com/hanneslfg/focushourglass
cd focushourglass
npm install
npm run dev
```

payments and email need their own keys: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `RESEND_API_KEY`, `HG_SUPABASE_URL`, `HG_SUPABASE_SERVICE_ROLE_KEY`.
