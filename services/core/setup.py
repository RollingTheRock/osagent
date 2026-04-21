# osagent-core
# Python service for LangGraph orchestration and tool registry

from setuptools import setup, find_packages

setup(
    name="osagent-core",
    version="0.1.0",
    packages=find_packages(),
    install_requires=[
        "fastapi>=0.104.0",
        "uvicorn>=0.24.0",
        "pyyaml>=6.0",
        "pydantic>=2.5.0",
        "langgraph>=0.0.50",
        "langchain>=0.1.0",
        "requests>=2.31.0",
    ],
    entry_points={
        "console_scripts": [
            "osagent-core=osagent_core.main:main",
        ],
    },
)
