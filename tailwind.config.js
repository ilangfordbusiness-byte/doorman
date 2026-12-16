/** @type {import('tailwindcss').Config} */
module.exports = {
  // hover: styles only on devices that can hover. On touch screens a tapped
  // button otherwise keeps its hover colour until you tap somewhere else.
  future: { hoverOnlyWhenSupported: true },
    darkMode: ["class"],
    content: ["./index.html", "./src/**/*.{ts,tsx,js,jsx}"],
  theme: {
  	extend: {
  		fontFamily: {
  			heading: ['var(--font-heading)'],
  			body: ['var(--font-body)'],
  			mono: ['var(--font-mono)'],
  		},
  		borderRadius: {
  			lg: 'var(--radius)',
  			md: 'calc(var(--radius) - 2px)',
  			sm: 'calc(var(--radius) - 4px)'
  		},
  		colors: {
  			background: 'hsl(var(--background))',
  			foreground: 'hsl(var(--foreground))',
  			card: {
  				DEFAULT: 'hsl(var(--card))',
  				foreground: 'hsl(var(--card-foreground))'
  			},
  			popover: {
  				DEFAULT: 'hsl(var(--popover))',
  				foreground: 'hsl(var(--popover-foreground))'
  			},
  			primary: {
  				DEFAULT: 'hsl(var(--primary))',
  				foreground: 'hsl(var(--primary-foreground))'
  			},
  			secondary: {
  				DEFAULT: 'hsl(var(--secondary))',
  				foreground: 'hsl(var(--secondary-foreground))'
  			},
  			muted: {
  				DEFAULT: 'hsl(var(--muted))',
  				foreground: 'hsl(var(--muted-foreground))'
  			},
  			accent: {
  				DEFAULT: 'hsl(var(--accent))',
  				foreground: 'hsl(var(--accent-foreground))'
  			},
  			destructive: {
  				DEFAULT: 'hsl(var(--destructive))',
  				foreground: 'hsl(var(--destructive-foreground))'
  			},
  			border: 'hsl(var(--border))',
  			input: 'hsl(var(--input))',
  			ring: 'hsl(var(--ring))',
  			chart: {
  				'1': 'hsl(var(--chart-1))',
  				'2': 'hsl(var(--chart-2))',
  				'3': 'hsl(var(--chart-3))',
  				'4': 'hsl(var(--chart-4))',
  				'5': 'hsl(var(--chart-5))'
  			},
  			sidebar: {
  				DEFAULT: 'hsl(var(--sidebar-background))',
  				foreground: 'hsl(var(--sidebar-foreground))',
  				primary: 'hsl(var(--sidebar-primary))',
  				'primary-foreground': 'hsl(var(--sidebar-primary-foreground))',
  				accent: 'hsl(var(--sidebar-accent))',
  				'accent-foreground': 'hsl(var(--sidebar-accent-foreground))',
  				border: 'hsl(var(--sidebar-border))',
  				ring: 'hsl(var(--sidebar-ring))'
  			}
  		},
  		keyframes: {
  			'accordion-down': {
  				from: {
  					height: '0'
  				},
  				to: {
  					height: 'var(--radix-accordion-content-height)'
  				}
  			},
  			'accordion-up': {
  				from: {
  					height: 'var(--radix-accordion-content-height)'
  				},
  				to: {
  					height: '0'
  				}
  			},
  			'holo-pan': {
  				'0%, 100%': {
  					backgroundPosition: '0% 50%'
  				},
  				'50%': {
  					backgroundPosition: '100% 50%'
  				}
  			},
  			'shine': {
  				'0%': {
  					transform: 'translateX(-150%)'
  				},
  				'55%, 100%': {
  					transform: 'translateX(450%)'
  				}
  			},
  			'shimmer': {
  				'100%': {
  					backgroundPosition: '-200% 0'
  				}
  			},
  			'float': {
  				'0%, 100%': {
  					transform: 'translateY(0)'
  				},
  				'50%': {
  					transform: 'translateY(-6px)'
  				}
  			},
  			'drift': {
  				'0%, 100%': {
  					transform: 'scale(1.35) translate(0, 0)'
  				},
  				'50%': {
  					transform: 'scale(1.45) translate(-3%, 2%)'
  				}
  			},
  			'logo-sway': {
  				'0%, 100%': {
  					transform: 'rotate(-6deg) scale(1.6)'
  				},
  				'50%': {
  					transform: 'rotate(6deg) scale(1.6)'
  				}
  			},
  			'glow-pulse': {
  				'0%, 100%': {
  					opacity: '0.55',
  					transform: 'scale(0.95)'
  				},
  				'50%': {
  					opacity: '1',
  					transform: 'scale(1.08)'
  				}
  			},
  			// Sign-in screen: the poster wall scrolls sideways (its content is
  			// doubled, so -50% loops seamlessly), the glows drift, and the main
  			// button breathes.
  			'marquee': {
  				from: {
  					transform: 'translateX(0)'
  				},
  				to: {
  					transform: 'translateX(-50%)'
  				}
  			},
  			'blob': {
  				to: {
  					transform: 'translate(60px, 40px) scale(1.15)'
  				}
  			},
  			'cta-glow': {
  				'0%, 100%': {
  					boxShadow: '0 0 0 1px hsl(270 90% 75% / 0.3), 0 10px 30px -8px hsl(270 90% 60% / 0.7)'
  				},
  				'50%': {
  					boxShadow: '0 0 0 1px hsl(270 90% 75% / 0.5), 0 10px 40px -6px hsl(270 90% 60% / 0.85)'
  				}
  			},
  			// Profile page: the green payouts button breathes so it is hard to miss.
  			'pay-glow': {
  				'0%, 100%': {
  					boxShadow: '0 10px 28px -12px hsl(155 80% 45% / 0.9)'
  				},
  				'50%': {
  					boxShadow: '0 10px 34px -8px hsl(155 80% 45% / 1)'
  				}
  			}
  		},
  		animation: {
  			'accordion-down': 'accordion-down 0.2s ease-out',
  			'accordion-up': 'accordion-up 0.2s ease-out',
  			'holo-pan': 'holo-pan 6s ease-in-out infinite',
  			'shine': 'shine 3.5s ease-in-out infinite',
  			'shimmer': 'shimmer 1.3s linear infinite',
  			'float': 'float 3.4s ease-in-out infinite',
  			'drift': 'drift 18s ease-in-out infinite',
  			'logo-sway': 'logo-sway 4s ease-in-out infinite',
  			'glow-pulse': 'glow-pulse 2.8s ease-in-out infinite',
  			'marquee': 'marquee 38s linear infinite',
  			'marquee-reverse': 'marquee 46s linear infinite reverse',
  			'blob': 'blob 12s ease-in-out infinite alternate',
  			'blob-reverse': 'blob 15s ease-in-out infinite alternate-reverse',
  			'cta-glow': 'cta-glow 3s ease-in-out infinite',
  			'pay-glow': 'pay-glow 3s ease-in-out infinite'
  		}
  	}
  },
  plugins: [require("tailwindcss-animate")],
}