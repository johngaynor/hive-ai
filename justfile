# Make a fresh checkout ready to work in: install the dependencies, which
# also builds dist/ through the prepare script. Safe to run twice.
setup:
    npm ci

# What setup makes again, so a task can throw it away.
made-by-setup:
    @echo node_modules/
    @echo dist/
